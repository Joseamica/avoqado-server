/**
 * 🔴 Dueño con dos organizaciones: la ficha de una sucursal de la OTRA organización (hz:0817eb11:D4).
 *
 * La sesión del DASHBOARD guarda la organización de la última sucursal elegida, pero el panel cambia de sucursal desde la
 * liga sin cambiar la sesión. `GET /dashboard/venues/:venueId` filtraba por la organización de la SESIÓN y daba 404:
 * «Documentación Fiscal» decía «Este registro ya no existe» y el dueño no podía subir su KYC.
 *
 * La ruta ya pasa por `checkPermission('venues:read')`, que resuelve el acceso contra la sucursal de la liga
 * (`req.params.venueId`): en la sesión del PANEL de la persona, la ficha se busca por la sucursal y no por la organización de la
 * sesión. Una sesión de alcance limitado (PIN de la TPV o del POS, la ayuda por WhatsApp, «Ver como») conserva el filtro, porque
 * `checkPermission` mira la cuenta y no el alcance de esa sesión (Codex r1).
 */
const mockGetVenueById = jest.fn()
jest.mock('@/services/dashboard/venue.dashboard.service', () => ({
  ...jest.requireActual('@/services/dashboard/venue.dashboard.service'),
  getVenueById: (...a: unknown[]) => mockGetVenueById(...a),
}))
jest.mock('@/services/dashboard/venueKyc.service', () => ({
  ...jest.requireActual('@/services/dashboard/venueKyc.service'),
  puedeVerDocumentosKyc: jest.fn().mockResolvedValue(true),
}))
jest.mock('@/services/access/rolVigente', () => ({
  ...jest.requireActual('@/services/access/rolVigente'),
  esSuperadminDeLaSesion: jest.fn().mockResolvedValue(false),
}))

import type { NextFunction, Request, Response } from 'express'
import { getVenueById, getVenueStatusHistory } from '@/controllers/dashboard/venue.dashboard.controller'

function makeRes(): Response {
  const res: Record<string, jest.Mock> = {}
  res.status = jest.fn(() => res)
  res.json = jest.fn(() => res)
  return res as unknown as Response
}

// Sesión en la organización A; la liga es de una sucursal de la organización B.
const sesionDelPanel = { userId: 'duena', orgId: 'org-a', venueId: 'venue-de-a', role: 'OWNER' }
const conSesion = (authContext: Record<string, unknown>) =>
  ({ params: { venueId: 'venue-de-b' }, authContext }) as unknown as Request<{ venueId: string }>
const req = conSesion(sesionDelPanel)

beforeEach(() => {
  jest.clearAllMocks()
  mockGetVenueById.mockResolvedValue({ id: 'venue-de-b', name: 'Sucursal B', organizationId: 'org-b', status: 'ACTIVE' })
})

describe('ficha de una sucursal de otra organización del mismo dueño', () => {
  it.each([
    ['la ficha (Documentación Fiscal)', getVenueById],
    ['el historial de estado', getVenueStatusHistory],
  ])('🔴 %s se busca por la sucursal de la liga, no por la organización de la sesión', async (_, controlador) => {
    const next = jest.fn() as unknown as NextFunction
    const res = makeRes()

    await (controlador as any)(req, res, next)

    expect(next).not.toHaveBeenCalled()
    expect(res.status).toHaveBeenCalledWith(200)
    expect(mockGetVenueById).toHaveBeenCalledWith('org-a', 'venue-de-b', expect.objectContaining({ skipOrgCheck: true }))
  })

  it.each([
    ['un PIN de la TPV', { terminalSerialNumber: 'AVQD-1' }],
    ['un PIN o una sesión del POS', { origen: 'POS' }],
    ['la ayuda por WhatsApp', { venueId: 'support-personal', orgId: 'support-personal' }],
    ['«Ver como»', { isImpersonating: true }],
    ['una invitación sin aceptar', { venueId: 'pending-invitation' }],
    ['un alta sin sucursal todavía', { venueId: 'pending' }],
  ])('regresión: %s conserva el filtro de la organización de la sesión', async (_, cambio) => {
    const res = makeRes()
    for (const controlador of [getVenueById, getVenueStatusHistory]) {
      mockGetVenueById.mockClear()
      await (controlador as any)(conSesion({ ...sesionDelPanel, ...cambio }), res, jest.fn())
      expect(mockGetVenueById).toHaveBeenCalledWith(expect.any(String), 'venue-de-b', expect.objectContaining({ skipOrgCheck: false }))
    }
  })
})
