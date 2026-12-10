/**
 * S4 (hz:ca384958:D3): el panel canjea con el origen PANEL. Un combo se canjea sólo en la caja al cobrar: el servicio lo rechaza con
 * 400 `STAMP_REWARD_ONLY_AT_CHECKOUT` y el controlador lo deja subir tal cual (el premio sigue PENDING).
 */
jest.mock('@/services/wallet/redeemStampReward.service', () => ({ redeemStampReward: jest.fn() }))

import { BadRequestError } from '@/errors/AppError'
import { redeemStampReward } from '@/services/wallet/redeemStampReward.service'
import { redeemStampRewardHandler } from '@/controllers/dashboard/loyalty.dashboard.controller'

const res = () => {
  const r: any = {}
  r.status = jest.fn().mockReturnValue(r)
  r.json = jest.fn().mockReturnValue(r)
  return r
}
const req = { params: { venueId: 'v1', rewardId: 'rw1' }, body: { orderId: 'o1' }, authContext: { userId: 'staff-1' } } as any

beforeEach(() => jest.clearAllMocks())

describe('redeemStampRewardHandler (panel)', () => {
  it('canjea con el origen PANEL y el usuario de la sesión', async () => {
    ;(redeemStampReward as jest.Mock).mockResolvedValue({ discountAmount: 45, rewardLabel: 'Café' })
    const r = res()

    await redeemStampRewardHandler(req, r)

    expect(redeemStampReward).toHaveBeenCalledWith('v1', 'o1', 'rw1', { staffId: 'staff-1', origen: { tipo: 'PANEL' } })
    expect(r.status).toHaveBeenCalledWith(200)
  })

  it('un combo: el rechazo del servicio sube tal cual (400) y no responde 200', async () => {
    ;(redeemStampReward as jest.Mock).mockRejectedValue(
      new BadRequestError('Este premio se canjea en la caja al cobrar', 'STAMP_REWARD_ONLY_AT_CHECKOUT'),
    )
    const r = res()

    await expect(redeemStampRewardHandler(req, r)).rejects.toMatchObject({ statusCode: 400, code: 'STAMP_REWARD_ONLY_AT_CHECKOUT' })
    expect(r.status).not.toHaveBeenCalled()
  })
})
