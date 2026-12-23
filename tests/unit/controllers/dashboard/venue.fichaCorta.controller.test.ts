/**
 * hz:a3cf9914:D31 (Codex r8 #5): quien abre «Este local» sólo con «Editar datos de la sucursal» recibe la ficha corta sin que el
 * SERVIDOR cargue antes la ficha completa (menús, mesas, personal, terminales, ajustes). Los demás, la ficha de siempre.
 */
import { NextFunction, Request, Response } from 'express'
import * as venueDashboardService from '@/services/dashboard/venue.dashboard.service'
import * as venueDashboardController from '@/controllers/dashboard/venue.dashboard.controller'

jest.mock('@/services/dashboard/venue.dashboard.service')

const res = () => {
  const r = { status: jest.fn(), json: jest.fn() } as unknown as Response
  ;(r.status as jest.Mock).mockReturnValue(r)
  return r
}
const pedir = (soloDatos: boolean) =>
  ({
    params: { venueId: 'v1' },
    authContext: { orgId: 'org-1', userId: 'u1', role: 'MANAGER', venueId: 'v1' },
    ...(soloDatos ? { soloDatosDeLaSucursal: true } : {}),
  }) as unknown as Request<{ venueId: string }>

beforeEach(() => jest.clearAllMocks())

describe('GET /venues/:venueId · ficha corta (D31)', () => {
  it('🔴 con la ficha corta no se lee la ficha completa', async () => {
    jest.mocked(venueDashboardService.getDatosDeLaSucursal).mockResolvedValue({ id: 'v1', name: 'Centro' } as never)
    const r = res()
    await venueDashboardController.getVenueById(pedir(true), r, jest.fn() as NextFunction)
    expect(venueDashboardService.getVenueById).not.toHaveBeenCalled()
    expect(r.json).toHaveBeenCalledWith({ id: 'v1', name: 'Centro' })
  })

  it('sin la ficha corta, la de siempre', async () => {
    jest.mocked(venueDashboardService.getVenueById).mockResolvedValue({ id: 'v1', name: 'Centro', menus: [] } as never)
    const r = res()
    await venueDashboardController.getVenueById(pedir(false), r, jest.fn() as NextFunction)
    expect(venueDashboardService.getDatosDeLaSucursal).not.toHaveBeenCalled()
    expect(r.json).toHaveBeenCalledWith({ id: 'v1', name: 'Centro', menus: [] })
  })
})
