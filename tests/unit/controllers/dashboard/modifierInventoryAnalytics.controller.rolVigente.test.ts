/**
 * hz:0817eb11:D6 — el SUPERADMIN del token no abre el negocio de otro si la base ya no lo confirma.
 */
import type { NextFunction, Request, Response } from 'express'

jest.mock('@/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }))
jest.mock('@/services/dashboard/modifierInventoryAnalytics.service', () => ({
  getModifierUsageStats: jest.fn().mockResolvedValue([]),
  getLowStockModifiers: jest.fn(),
  getModifierInventoryDetails: jest.fn(),
  getModifierGroupAnalytics: jest.fn(),
}))
jest.mock('@/services/access/rolVigente', () => ({ esSuperadminDeLaSesion: jest.fn(), esSuperadminReal: jest.fn(), rolVigente: jest.fn() }))

import { getModifierUsageStatsHandler } from '@/controllers/dashboard/modifierInventoryAnalytics.controller'
import * as analytics from '@/services/dashboard/modifierInventoryAnalytics.service'
import { esSuperadminDeLaSesion } from '@/services/access/rolVigente'
import { ForbiddenError } from '@/errors/AppError'

// El token es de OTRO negocio (venue-token) y la URL pide venue-ajeno.
const req = (role: string) =>
  ({
    params: { venueId: 'venue-ajeno' },
    query: {},
    authContext: { userId: 'staff-1', orgId: 'org-1', venueId: 'venue-token', role },
  }) as unknown as Request<{ venueId: string }>

const res = () => {
  const r = { status: jest.fn(), json: jest.fn() } as unknown as Response
  ;(r.status as jest.Mock).mockReturnValue(r)
  return r
}

beforeEach(() => jest.clearAllMocks())

describe('analítica de modificadores — cruce de negocio', () => {
  it('SUPERADMIN confirmado en la base: puede mirar otro negocio', async () => {
    jest.mocked(esSuperadminDeLaSesion).mockResolvedValue(true)
    const next = jest.fn() as NextFunction
    await getModifierUsageStatsHandler(req('SUPERADMIN'), res(), next)
    expect(analytics.getModifierUsageStats).toHaveBeenCalledWith('venue-ajeno', expect.anything())
    expect(next).not.toHaveBeenCalled()
  })

  it('🔴 el token dice SUPERADMIN y la base ya no: 403 y no toca el negocio ajeno', async () => {
    jest.mocked(esSuperadminDeLaSesion).mockResolvedValue(false)
    const next = jest.fn() as NextFunction
    await getModifierUsageStatsHandler(req('SUPERADMIN'), res(), next)
    expect(next).toHaveBeenCalledWith(expect.any(ForbiddenError))
    expect(analytics.getModifierUsageStats).not.toHaveBeenCalled()
  })
})
