/**
 * hz:0817eb11:D6 — la lista de personas a las que se puede «Ver como» (nombres y puestos de todo el personal de un
 * negocio) sólo se entrega a quien HOY es superadmin en la base.
 */
import type { Request, Response } from 'express'

jest.mock('@/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }))
jest.mock('@/services/dashboard/impersonation.service', () => {
  const real = jest.requireActual('@/services/dashboard/impersonation.service')
  return { ...real, getEligibleTargets: jest.fn(), resolveImpersonationVenueId: jest.fn() }
})
jest.mock('@/services/access/rolVigente', () => ({ esSuperadminDeLaSesion: jest.fn(), esSuperadminReal: jest.fn(), rolVigente: jest.fn() }))

import { eligibleTargetsHandler } from '@/controllers/dashboard/impersonation.controller'
import { getEligibleTargets, resolveImpersonationVenueId } from '@/services/dashboard/impersonation.service'
import { esSuperadminDeLaSesion } from '@/services/access/rolVigente'

const res = () => {
  const r: any = { statusCode: 200, body: undefined }
  r.status = (code: number) => ((r.statusCode = code), r)
  r.json = (payload: unknown) => ((r.body = payload), r)
  return r as Response & { statusCode: number; body: any }
}

const req = (extra: Record<string, unknown> = {}) =>
  ({
    query: {},
    authContext: { userId: 'staff-super', orgId: 'org-1', venueId: 'venue-1', role: 'SUPERADMIN', ...extra },
  }) as unknown as Request

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(resolveImpersonationVenueId).mockResolvedValue('venue-1')
  jest.mocked(getEligibleTargets).mockResolvedValue([] as never)
})

describe('eligibleTargetsHandler — quién ve a quién se puede «Ver como»', () => {
  it('SUPERADMIN confirmado en la base: recibe la lista', async () => {
    jest.mocked(esSuperadminDeLaSesion).mockResolvedValue(true)
    const r = res()
    await eligibleTargetsHandler(req(), r, jest.fn())
    expect(esSuperadminDeLaSesion).toHaveBeenCalledWith({ userId: 'staff-super', role: 'SUPERADMIN' })
    expect(r.statusCode).toBe(200)
  })

  it('🔴 el token dice SUPERADMIN y la base ya no: 403 y no se lista al personal', async () => {
    jest.mocked(esSuperadminDeLaSesion).mockResolvedValue(false)
    const r = res()
    await eligibleTargetsHandler(req(), r, jest.fn())
    expect(r.statusCode).toBe(403)
    expect(getEligibleTargets).not.toHaveBeenCalled()
  })

  it('durante «Ver como» se confirma a la persona REAL (quien actúa), no al objetivo', async () => {
    jest.mocked(esSuperadminDeLaSesion).mockResolvedValue(true)
    await eligibleTargetsHandler(
      req({ userId: 'staff-objetivo', role: 'WAITER', isImpersonating: true, realUserId: 'staff-super', realRole: 'SUPERADMIN' }),
      res(),
      jest.fn(),
    )
    expect(esSuperadminDeLaSesion).toHaveBeenCalledWith({ userId: 'staff-super', role: 'SUPERADMIN' })
  })
})
