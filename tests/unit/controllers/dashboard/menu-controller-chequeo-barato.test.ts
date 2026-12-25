/**
 * Los handlers del menú verifican el venue con el chequeo BARATO.
 *
 * Los 29 handlers de menu.dashboard.controller comparten `checkVenueAccess`. Hasta el
 * 2026-09-01 ese helper llamaba a `getVenueById`, que carga el venue COMPLETO con sus
 * relaciones — pagar eso en cada petición del menú (sólo para saber si el venue existe)
 * fue la causa del incidente de ese día. Esta prueba fija que el helper usa
 * `assertVenueAccessible` (select { id }) y nunca vuelve a `getVenueById`.
 */
import { Request, Response, NextFunction } from 'express'
import * as venueService from '@/services/dashboard/venue.dashboard.service'
import * as menuCategoryService from '@/services/dashboard/menu.dashboard.service'
import { getMenusHandler, listMenuCategoriesHandler, updateMenuHandler } from '@/controllers/dashboard/menu.dashboard.controller'
import { esSuperadminDeLaSesion } from '@/services/access/rolVigente'

jest.mock('@/services/dashboard/venue.dashboard.service')
jest.mock('@/services/dashboard/menu.dashboard.service')
jest.mock('@/services/access/rolVigente', () => ({ esSuperadminDeLaSesion: jest.fn(), esSuperadminReal: jest.fn(), rolVigente: jest.fn() }))

const assertVenueAccessible = jest.mocked(venueService.assertVenueAccessible)
const getVenueById = jest.mocked(venueService.getVenueById)

const makeReq = (role = 'OWNER') =>
  ({
    params: { venueId: 'venue-1' },
    authContext: { userId: 'staff-1', orgId: 'org-1', role },
  }) as unknown as Request<{ venueId: string }>

const makeRes = () => {
  const res = { status: jest.fn(), json: jest.fn() } as unknown as Response
  ;(res.status as jest.Mock).mockReturnValue(res)
  return res
}

beforeEach(() => {
  jest.clearAllMocks()
  assertVenueAccessible.mockResolvedValue(undefined)
  jest.mocked(esSuperadminDeLaSesion).mockResolvedValue(false)
  jest.mocked(menuCategoryService.getMenus).mockResolvedValue([] as never)
  jest.mocked(menuCategoryService.listMenuCategoriesForVenue).mockResolvedValue([] as never)
})

describe('menu controller — chequeo de venue barato', () => {
  it('getMenusHandler usa assertVenueAccessible y NUNCA getVenueById', async () => {
    const next = jest.fn() as NextFunction
    await getMenusHandler(makeReq(), makeRes(), next)

    expect(assertVenueAccessible).toHaveBeenCalledWith('org-1', 'venue-1', { skipOrgCheck: false, oOperativa: false })
    expect(getVenueById).not.toHaveBeenCalled()
    expect(next).not.toHaveBeenCalled()
  })

  it('listMenuCategoriesHandler usa assertVenueAccessible y NUNCA getVenueById', async () => {
    const next = jest.fn() as NextFunction
    await listMenuCategoriesHandler(makeReq(), makeRes(), next)

    expect(assertVenueAccessible).toHaveBeenCalledTimes(1)
    expect(getVenueById).not.toHaveBeenCalled()
  })

  it('SUPERADMIN de verdad (la base lo confirma) pasa skipOrgCheck: true', async () => {
    jest.mocked(esSuperadminDeLaSesion).mockResolvedValue(true)
    const next = jest.fn() as NextFunction
    await getMenusHandler(makeReq('SUPERADMIN'), makeRes(), next)

    expect(esSuperadminDeLaSesion).toHaveBeenCalledWith(expect.objectContaining({ userId: 'staff-1', role: 'SUPERADMIN' }))
    expect(assertVenueAccessible).toHaveBeenCalledWith('org-1', 'venue-1', { skipOrgCheck: true, oOperativa: false })
  })

  it('🔴 hz:0817eb11:D6: el token dice SUPERADMIN pero la base ya no: NO salta el chequeo de organización', async () => {
    jest.mocked(esSuperadminDeLaSesion).mockResolvedValue(false)
    const next = jest.fn() as NextFunction
    await getMenusHandler(makeReq('SUPERADMIN'), makeRes(), next)

    expect(assertVenueAccessible).toHaveBeenCalledWith('org-1', 'venue-1', { skipOrgCheck: false, oOperativa: false })
  })

  it('un venue inaccesible corta el handler (el error del assert viaja a next)', async () => {
    const boom = new Error('Venue with ID venue-1 not found or not accessible by your organization.')
    assertVenueAccessible.mockRejectedValue(boom)
    const next = jest.fn() as NextFunction

    await getMenusHandler(makeReq(), makeRes(), next)

    expect(next).toHaveBeenCalledWith(boom)
    expect(menuCategoryService.getMenus).not.toHaveBeenCalled()
  })
})

describe('updateMenuHandler (Codex r3 #6)', () => {
  it('le pasa al servicio quién edita (authContext.userId) para que MENU_UPDATED no quede anónimo', async () => {
    jest.mocked(menuCategoryService.updateMenu).mockResolvedValue({ id: 'menu-1' } as never)
    const req = {
      params: { venueId: 'venue-1', menuId: 'menu-1' },
      body: { appliesToOnline: false },
      authContext: { orgId: 'org-1', role: 'OWNER', userId: 'staff-1' },
    } as unknown as Request<{ venueId: string; menuId: string }>
    const next = jest.fn() as NextFunction

    await updateMenuHandler(req as never, makeRes(), next)

    expect(menuCategoryService.updateMenu).toHaveBeenCalledWith('venue-1', 'menu-1', { appliesToOnline: false }, 'staff-1')
    expect(next).not.toHaveBeenCalled()
  })
})
