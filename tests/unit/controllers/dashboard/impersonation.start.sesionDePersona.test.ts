/**
 * hz:b18b3ed3:D4 — «Ver como» sólo se arranca desde el panel de la propia persona. Una sesión abierta por PIN en un
 * aparato (TPV: `terminalSerialNumber`; POS: `origen`) o la de la ayuda por WhatsApp no puede emitir un token de «Ver
 * como», aunque la cuenta sea SUPERADMIN: ese token ya no lleva la marca de aparato.
 */
import type { Request, Response } from 'express'

jest.mock('@/services/dashboard/impersonation.service', () => {
  const real = jest.requireActual('@/services/dashboard/impersonation.service')
  return {
    ...real,
    startImpersonation: jest.fn(),
    resolveImpersonationVenueId: jest.fn(),
  }
})

import { startHandler } from '@/controllers/dashboard/impersonation.controller'
import { resolveImpersonationVenueId, startImpersonation } from '@/services/dashboard/impersonation.service'

function res() {
  const r: any = { statusCode: 200, body: undefined }
  r.status = (code: number) => ((r.statusCode = code), r)
  r.json = (payload: unknown) => ((r.body = payload), r)
  r.cookie = () => r
  return r as Response & { statusCode: number; body: any }
}

function req(extra: Record<string, unknown>) {
  return {
    cookies: {},
    headers: {},
    body: { mode: 'role', targetRole: 'WAITER', reason: 'Revisar un reporte del cliente' },
    authContext: { userId: 'staff-super', orgId: 'org-1', venueId: 'venue-1', role: 'SUPERADMIN', ...extra },
  } as unknown as Request
}

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(resolveImpersonationVenueId).mockResolvedValue('venue-1')
  jest.mocked(startImpersonation).mockRejectedValue(new Error('llegó al servicio'))
})

it.each([
  ['la TPV (PIN en la terminal)', { terminalSerialNumber: 'AVQD-2840744167' }],
  ['el POS (PIN en la tablet)', { origen: 'POS' }],
  ['la ayuda por WhatsApp', { venueId: 'support-personal' }],
])('una sesión de %s recibe 403 y no llega a arrancar «Ver como»', async (_nombre, extra) => {
  const r = res()
  await startHandler(req(extra), r, jest.fn())
  expect(r.statusCode).toBe(403)
  expect(r.body).toEqual(expect.objectContaining({ code: 'PANEL_SESSION_REQUIRED' }))
  expect(startImpersonation).not.toHaveBeenCalled()
})

it('la sesión del panel de un superadmin sigue pasando a arrancar «Ver como»', async () => {
  const r = res()
  await startHandler(req({ sid: 'sesion-1' }), r, jest.fn())
  expect(startImpersonation).toHaveBeenCalledWith(expect.objectContaining({ sid: 'sesion-1' })) // hz:4c6cc82a:D1
})
