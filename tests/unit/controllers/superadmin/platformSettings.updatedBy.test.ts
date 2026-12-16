/**
 * hz:nube0000:na9df12b — el PATCH de platform-settings guardaba `updatedById` (y el `staffId` de su bitácora) en null: leía
 * `authContext.staffId`, que no existe; el campo es `userId` (`.claude/rules/critical-warnings.md`, «authContext»).
 */
jest.mock('@/services/superadmin/platformSettings.service', () => ({ updatePlatformSettings: jest.fn() }))

import { Request, Response } from 'express'
import { updatePlatformSettings as patch } from '@/controllers/superadmin/platformSettings.controller'
import { updatePlatformSettings } from '@/services/superadmin/platformSettings.service'

const res = () => {
  const r = { status: jest.fn(), json: jest.fn() }
  r.status.mockReturnValue(r)
  return r as unknown as Response & typeof r
}

describe('PATCH platform-settings · quién lo cambió', () => {
  beforeEach(() =>
    jest
      .mocked(updatePlatformSettings)
      .mockReset()
      .mockResolvedValue({ id: 'default', vatRateBps: 1600 } as never),
  )

  it('guarda el userId del token como autor del cambio', async () => {
    const req = { body: { vatRateBps: 800 }, authContext: { userId: 'staff-superadmin-1', venueId: 'v1' } } as unknown as Request
    await patch(req, res())
    expect(updatePlatformSettings).toHaveBeenCalledWith({ vatRateBps: 800 }, 'staff-superadmin-1')
  })

  it('sigue validando el importe: un IVA fuera de rango no llega al servicio', async () => {
    const r = res()
    await patch({ body: { vatRateBps: 9000 }, authContext: { userId: 'u' } } as unknown as Request, r)
    expect(r.status).toHaveBeenCalledWith(400)
    expect(updatePlatformSettings).not.toHaveBeenCalled()
  })
})
