/**
 * 🔴 Quien trabaja en dos organizaciones: «Menú» y «Menú del aparato» de la sucursal que ve (hz:76b83345:D3).
 *
 * Al volver a entrar, el DASHBOARD abre la última sucursal usada, pero la sesión puede nacer en otra. Las rutas ya pasaron
 * `checkPermission` contra la sucursal de la liga; después, el menú la buscaba en la organización de la SESIÓN y daba 404.
 * Misma regla que las escrituras de la ficha (rumbo A del founder, hz:82a72277:D2): en el panel de la propia persona, una
 * sucursal de otra organización sólo si está operativa. Una sesión de alcance limitado conserva el filtro.
 */
import type { NextFunction, Request, Response } from 'express'
import { prismaMock } from '@tests/__helpers__/setup'

jest.mock('@/services/dashboard/menu.dashboard.service')
jest.mock('@/services/devices/deviceMenus.service')
jest.mock('@/services/access/rolVigente', () => ({
  ...jest.requireActual('@/services/access/rolVigente'),
  esSuperadminDeLaSesion: jest.fn().mockResolvedValue(false),
}))

import { getMenusHandler, createMenuCategoryHandler, listModifierGroupsHandler } from '@/controllers/dashboard/menu.dashboard.controller'
import { listDeviceMenusHandler, setTerminalMenusHandler } from '@/controllers/dashboard/deviceMenus.dashboard.controller'
import { OPERATIONAL_VENUE_STATUSES } from '@/lib/venueStatus.constants'

// Sesión en la organización A; la liga es de una sucursal de la organización B.
const sesionDelPanel = { userId: 'gerente', orgId: 'org-a', venueId: 'cventadea', role: 'MANAGER' }

async function donde(handler: unknown, authContext: Record<string, unknown>): Promise<unknown> {
  prismaMock.venue.findFirst.mockReset()
  prismaMock.venue.findFirst.mockResolvedValue({ id: 'venue-de-b' } as never)
  const res = { json: jest.fn(), send: jest.fn() } as unknown as Response
  res.status = jest.fn(() => res) as never
  const next = jest.fn() as unknown as NextFunction
  const req = { params: { venueId: 'venue-de-b', tpvId: 't' }, query: {}, body: {}, authContext } as unknown as Request
  await (handler as (q: Request, s: Response, n: NextFunction) => Promise<void>)(req, res, next)
  expect(next).not.toHaveBeenCalled()
  return prismaMock.venue.findFirst.mock.calls[0][0]?.where
}

describe.each([
  ['ver los menús', getMenusHandler],
  ['ver los modificadores', listModifierGroupsHandler],
  ['crear una categoría', createMenuCategoryHandler],
  ['ver el menú de cada aparato', listDeviceMenusHandler],
  ['cambiar el menú de un aparato', setTerminalMenusHandler],
])('%s de una sucursal de otra organización', (_, handler) => {
  it('🔴 en el panel de la persona la encuentra si está operativa, sin importar en qué organización nació la sesión', async () => {
    expect(await donde(handler, sesionDelPanel)).toEqual({
      id: 'venue-de-b',
      OR: [{ organizationId: 'org-a' }, { status: { in: OPERATIONAL_VENUE_STATUSES } }],
    })
  })

  it.each([
    ['un PIN de la TPV', { terminalSerialNumber: 'AVQD-1' }],
    ['un PIN o una sesión del POS', { origen: 'POS' }],
    ['la ayuda por WhatsApp', { venueId: 'support-personal' }],
    ['«Ver como»', { isImpersonating: true }],
    ['una invitación sin aceptar', { venueId: 'pending-invitation' }],
    ['un alta sin sucursal todavía', { venueId: 'pending' }],
    ['un PIN de gerente prestado', { overrideAuthorizedBy: 'otra-gerente' }],
  ])('regresión: %s sólo encuentra las de la organización de la sesión', async (_sesion, cambio) => {
    expect(await donde(handler, { ...sesionDelPanel, ...cambio })).toEqual({ id: 'venue-de-b', organizationId: 'org-a' })
  })
})
