/**
 * hz:0817eb11:D6 — «SUPERADMIN entra a cualquier negocio» sólo si la base lo confirma, no porque lo diga el token (24 h).
 */
import type { NextFunction, Request, Response } from 'express'

jest.mock('@/services/dashboard/venue.dashboard.service', () => ({ assertVenueAccessible: jest.fn() }))
jest.mock('@/services/devices/deviceMenus.service', () => ({
  listDeviceMenus: jest.fn().mockResolvedValue({ terminals: [] }),
  listDeviceMenuOptions: jest.fn(),
  setTerminalMenus: jest.fn(),
}))
jest.mock('@/services/access/rolVigente', () => ({ esSuperadminDeLaSesion: jest.fn(), esSuperadminReal: jest.fn(), rolVigente: jest.fn() }))

import { listDeviceMenusHandler } from '@/controllers/dashboard/deviceMenus.dashboard.controller'
import { assertVenueAccessible } from '@/services/dashboard/venue.dashboard.service'
import { esSuperadminDeLaSesion } from '@/services/access/rolVigente'

const req = {
  params: { venueId: 'venue-1' },
  query: { page: 1, pageSize: 20 },
  authContext: { userId: 'staff-1', orgId: 'org-1', role: 'SUPERADMIN' },
} as unknown as Request

const res = () => {
  const r = { status: jest.fn(), json: jest.fn() } as unknown as Response
  ;(r.status as jest.Mock).mockReturnValue(r)
  return r
}

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(assertVenueAccessible).mockResolvedValue(undefined)
})

describe('menús del aparato — quién entra a cualquier negocio', () => {
  it('SUPERADMIN confirmado en la base: salta el chequeo de organización', async () => {
    jest.mocked(esSuperadminDeLaSesion).mockResolvedValue(true)
    await listDeviceMenusHandler(req, res(), jest.fn() as NextFunction)
    expect(assertVenueAccessible).toHaveBeenCalledWith('org-1', 'venue-1', { skipOrgCheck: true, oOperativa: false })
  })

  it('🔴 el token dice SUPERADMIN y la base ya no: NO salta el chequeo de organización', async () => {
    jest.mocked(esSuperadminDeLaSesion).mockResolvedValue(false)
    await listDeviceMenusHandler(req, res(), jest.fn() as NextFunction)
    expect(assertVenueAccessible).toHaveBeenCalledWith('org-1', 'venue-1', { skipOrgCheck: false, oOperativa: false })
  })
})
