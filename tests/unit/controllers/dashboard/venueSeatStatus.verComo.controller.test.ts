/**
 * El estado del plan calcula «Volverán» con el puesto de QUIEN MIRA (hz:4f44541a:D13). En «Ver como» por puesto, ese es el
 * puesto que se está viendo, no la ficha real de soporte (Codex c4 #4): un gerente no puede volver a activar a una administradora.
 */
jest.mock('@/services/dashboard/seatReconciliation.service', () => ({ getVenueSeatStatus: jest.fn() }))

import type { Request, Response } from 'express'
import { StaffRole } from '@prisma/client'
import { getVenueSeatStatus as servicio } from '@/services/dashboard/seatReconciliation.service'
import { getVenueSeatStatus } from '@/controllers/dashboard/venue.dashboard.controller'

function makeRes(): Response {
  const res: Record<string, jest.Mock> = {}
  res.status = jest.fn(() => res)
  res.json = jest.fn(() => res)
  return res as unknown as Response
}
const makeReq = (extra: Record<string, unknown>) =>
  ({ params: { venueId: 'venue_1' }, ...extra }) as unknown as Request<{ venueId: string }>

beforeEach(() => {
  jest.clearAllMocks()
  ;(servicio as jest.Mock).mockResolvedValue({ cap: null })
})

describe('GET plan/seat-status: con qué puesto se calcula «Volverán»', () => {
  it('sin «Ver como», con el puesto que resolvió checkPermission', async () => {
    await getVenueSeatStatus(
      makeReq({ resolvedRole: StaffRole.MANAGER, authContext: { userId: 'u', role: StaffRole.MANAGER } }),
      makeRes(),
      jest.fn(),
    )
    expect(servicio).toHaveBeenCalledWith('venue_1', { callerRole: StaffRole.MANAGER })
  })

  it('🔴 «Ver como GERENTE» (por puesto): con GERENTE, no con la ficha SUPERADMIN real de soporte', async () => {
    const req = makeReq({
      resolvedRole: StaffRole.SUPERADMIN,
      authContext: {
        userId: 'soporte',
        role: StaffRole.MANAGER,
        isImpersonating: true,
        impersonation: { mode: 'role', impersonatedUserId: null, impersonatedRole: StaffRole.MANAGER, expiresAt: 0, extensionsUsed: 0 },
      },
    })
    await getVenueSeatStatus(req, makeRes(), jest.fn())
    expect(servicio).toHaveBeenCalledWith('venue_1', { callerRole: StaffRole.MANAGER })
  })

  it('«Ver como» a una persona: con el puesto que resolvió para ESA persona en esta sucursal', async () => {
    const req = makeReq({
      resolvedRole: StaffRole.CASHIER,
      authContext: {
        userId: 'persona',
        role: StaffRole.MANAGER,
        isImpersonating: true,
        impersonation: {
          mode: 'user',
          impersonatedUserId: 'persona',
          impersonatedRole: StaffRole.MANAGER,
          expiresAt: 0,
          extensionsUsed: 0,
        },
      },
    })
    await getVenueSeatStatus(req, makeRes(), jest.fn())
    expect(servicio).toHaveBeenCalledWith('venue_1', { callerRole: StaffRole.CASHIER })
  })
})
