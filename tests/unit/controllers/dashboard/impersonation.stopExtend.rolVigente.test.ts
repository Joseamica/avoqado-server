/**
 * hz:0817eb11:D6 — «Salir» y «Extender» de «Ver como»: a quien ya no es superadmin en la base se le contesta 403 y se le
 * cierra la cookie de la sesión de «Ver como» (no se queda con un token que ya no sirve).
 */
import type { Request, Response } from 'express'
import jwt from 'jsonwebtoken'

jest.mock('@/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }))
jest.mock('@/services/dashboard/impersonation.service', () => {
  const real = jest.requireActual('@/services/dashboard/impersonation.service')
  return { ...real, stopImpersonation: jest.fn(), extendImpersonation: jest.fn() }
})

import { stopHandler, extendHandler } from '@/controllers/dashboard/impersonation.controller'
import { ImpersonationError, stopImpersonation, extendImpersonation } from '@/services/dashboard/impersonation.service'
import { IMPERSONATION_ERROR_CODES } from '@/types/impersonation'

const res = () => {
  const r: any = { statusCode: 200, body: undefined, cleared: [] as string[], cookies: [] as string[] }
  r.status = (code: number) => ((r.statusCode = code), r)
  r.json = (payload: unknown) => ((r.body = payload), r)
  r.clearCookie = (name: string) => r.cleared.push(name)
  r.cookie = (name: string) => r.cookies.push(name)
  return r as Response & { statusCode: number; body: any; cleared: string[]; cookies: string[] }
}

const token = jwt.sign({ jti: 'jti-1', exp: Math.floor(Date.now() / 1000) + 600 }, 'x')
const req = () =>
  ({
    cookies: { accessToken: token },
    ip: '127.0.0.1',
    headers: {},
    authContext: {
      userId: 'staff-objetivo',
      sid: 'sesion-1',
      orgId: 'org-1',
      venueId: 'venue-1',
      role: 'WAITER',
      isImpersonating: true,
      realUserId: 'staff-super',
      realRole: 'SUPERADMIN',
      impersonation: {
        mode: 'role',
        impersonatedUserId: null,
        impersonatedRole: 'WAITER',
        expiresAt: Math.floor(Date.now() / 1000) + 300,
        extensionsUsed: 0,
      },
    },
  }) as unknown as Request

const noEsSuperadmin = () =>
  new ImpersonationError(403, IMPERSONATION_ERROR_CODES.NOT_SUPERADMIN, 'Ya no eres SUPERADMIN. Inicia sesión de nuevo.')

beforeEach(() => jest.clearAllMocks())

describe.each([
  ['Salir', stopHandler, stopImpersonation],
  ['Extender', extendHandler, extendImpersonation],
])('«%s» de «Ver como» para quien ya no es superadmin', (_nombre, handler, servicio) => {
  it('🔴 403 y la cookie de la sesión se cierra', async () => {
    jest.mocked(servicio as jest.Mock).mockRejectedValue(noEsSuperadmin())
    const r = res()
    await handler(req(), r, jest.fn())
    expect(r.statusCode).toBe(403)
    expect(r.body).toMatchObject({ code: IMPERSONATION_ERROR_CODES.NOT_SUPERADMIN })
    expect(r.cleared).toContain('accessToken')
  })

  it('hz:4c6cc82a:D1: lleva la sesión de quien actúa', async () => {
    jest.mocked(servicio as jest.Mock).mockRejectedValue(noEsSuperadmin())
    await handler(req(), res(), jest.fn())
    expect(servicio).toHaveBeenCalledWith(expect.objectContaining({ sid: 'sesion-1' }))
  })

  it('otro error (400) no cierra la cookie', async () => {
    jest.mocked(servicio as jest.Mock).mockRejectedValue(new ImpersonationError(400, IMPERSONATION_ERROR_CODES.MAX_EXTENSIONS, 'Máximo.'))
    const r = res()
    await handler(req(), r, jest.fn())
    expect(r.statusCode).toBe(400)
    expect(r.cleared).toHaveLength(0)
  })
})
