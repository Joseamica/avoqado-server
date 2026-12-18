import { prismaMock } from '../../../__helpers__/setup'
const seatCap = jest.fn()
const execute = jest.fn()
const clearPending = jest.fn()
jest.mock('@/services/access/seatCap.service', () => ({ getVenueSeatCap: (...args: unknown[]) => seatCap(...args) }))
jest.mock('@/services/dashboard/seatReconciliation.service', () => ({
  executeSeatReconciliation: (...args: unknown[]) => execute(...args),
  clearPendingReconciliation: (...args: unknown[]) => clearPending(...args),
}))
import { settleSeatsAfterHybridDelivery, endLapsedHybridContracts } from '@/services/launchCampaigns/hybridSeats'

const replacing = {
  replaces: ['sub_origin'],
  input: { lines: [], replaceSubscriptionIds: ['sub_origin'], dropFeatureCodes: [], keepStaffVenueIds: ['sv_owner', 'sv_ana'] },
}
const adding = { replaces: [], input: { lines: [], replaceSubscriptionIds: [], dropFeatureCodes: [] } }

beforeEach(() => {
  prismaMock.hybridBillingOperation.findUnique.mockResolvedValue(null)
  prismaMock.hybridBillingOperation.upsert.mockResolvedValue({})
  seatCap.mockReset()
  execute.mockReset().mockResolvedValue(2)
  clearPending.mockReset().mockResolvedValue(true)
  prismaMock.venueFeature.findFirst.mockReset().mockResolvedValue(null) // no classic plan row behind the replaced subscriptions
})

describe('settleSeatsAfterHybridDelivery', () => {
  it('a paid plan that replaced the classic plan brings nobody back by itself (hz:4f44541a:D13), drops its pending choice and marks the purchase', async () => {
    seatCap.mockResolvedValue(null)
    prismaMock.venueFeature.findFirst.mockResolvedValue({ id: 'vf_pro' })
    await settleSeatsAfterHybridDelivery('venue', 'purchase', replacing as never)
    expect(clearPending).toHaveBeenCalledWith('venue')
    expect(execute).not.toHaveBeenCalled()
    expect(prismaMock.venueFeature.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { venueId: 'venue', stripeSubscriptionId: { in: ['sub_origin'] }, feature: { code: { in: ['PLAN_PRO', 'PLAN_PREMIUM'] } } },
      }),
    )
    expect(prismaMock.hybridBillingOperation.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { purchaseId_step: { purchaseId: 'purchase', step: 'SEATS' } },
        create: expect.objectContaining({ step: 'SEATS', status: 'OBSERVED', resultHash: expect.stringMatching(/^[a-f0-9]{64}$/) }),
      }),
    )
  })

  // 🔴 A classic plan with a scheduled downgrade holds the owner's "who stays"; a functions-only purchase must not erase it,
  // or the automatic order runs instead of the owner's choice when that classic plan ends.
  it('🔴 a functions-only purchase on a paid venue keeps the owner’s pending choice', async () => {
    seatCap.mockResolvedValue(null)
    await settleSeatsAfterHybridDelivery('venue', 'purchase', adding as never)
    expect(clearPending).not.toHaveBeenCalled()
    expect(prismaMock.venueFeature.findFirst).not.toHaveBeenCalled()
  })

  it('🔴 replacing only a hybrid subscription (not the classic plan) keeps the owner’s pending choice', async () => {
    seatCap.mockResolvedValue(null)
    await settleSeatsAfterHybridDelivery('venue', 'purchase', replacing as never)
    expect(clearPending).not.toHaveBeenCalled()
  })

  it('a replacement that leaves the venue on Free applies the cap with the choice from the quote', async () => {
    seatCap.mockResolvedValue(2)
    await settleSeatsAfterHybridDelivery('venue', 'purchase', replacing as never)
    expect(execute).toHaveBeenCalledWith('venue', { keepStaffVenueIds: ['sv_owner', 'sv_ana'] })
  })

  it('buying functions on a venue that was already on Free touches nobody', async () => {
    seatCap.mockResolvedValue(2)
    await settleSeatsAfterHybridDelivery('venue', 'purchase', adding as never)
    expect(execute).not.toHaveBeenCalled()
    expect(prismaMock.hybridBillingOperation.upsert).toHaveBeenCalled()
  })

  it('a replayed delivery never re-applies the choice made at checkout', async () => {
    prismaMock.hybridBillingOperation.findUnique.mockResolvedValue({ resultHash: 'a'.repeat(64) })
    await settleSeatsAfterHybridDelivery('venue', 'purchase', replacing as never)
    expect(seatCap).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
  })

  it('a failure leaves no mark, so the next replay retries', async () => {
    seatCap.mockResolvedValue(2)
    execute.mockRejectedValue(new Error('db down'))
    await expect(settleSeatsAfterHybridDelivery('venue', 'purchase', replacing as never)).rejects.toThrow('db down')
    expect(prismaMock.hybridBillingOperation.upsert).not.toHaveBeenCalled()
  })
})

describe('endLapsedHybridContracts', () => {
  beforeEach(() => {
    prismaMock.hybridContract.updateMany.mockResolvedValue({ count: 1 })
  })

  it('does nothing while no cancellation has taken effect', async () => {
    prismaMock.hybridContract.findMany.mockResolvedValue([])
    await expect(endLapsedHybridContracts('venue', 'purchase')).resolves.toBe(0)
    expect(prismaMock.hybridContract.updateMany).not.toHaveBeenCalled()
  })

  it('a lapsed PLAN contract applies the Free cap first, then ends and audits', async () => {
    prismaMock.hybridContract.findMany.mockResolvedValue([
      { id: 'hc_plan', planTier: 'PRO', publication: { definition: { kind: 'PLAN' } } },
    ])
    const order: string[] = []
    execute.mockImplementation(async () => {
      order.push('seats')
      return 1
    })
    prismaMock.hybridContract.updateMany.mockImplementation(async () => {
      order.push('end')
      return { count: 1 }
    })
    await expect(endLapsedHybridContracts('venue', 'purchase')).resolves.toBe(1)
    expect(order).toEqual(['seats', 'end'])
    expect(prismaMock.hybridContract.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { purchaseId: 'purchase', venueId: 'venue', endedAt: null, cancelAt: { lte: expect.any(Date) } },
        take: 9,
      }),
    )
    expect(prismaMock.activityLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'HYBRID_ACCESS_ENDED',
          entityId: 'purchase',
          data: { contractIds: ['hc_plan'], reason: 'RENEWAL_CANCELLED' },
        }),
      }),
    )
  })

  it('a lapsed functions-only contract ends without touching the team', async () => {
    prismaMock.hybridContract.findMany.mockResolvedValue([
      { id: 'hc_fn', planTier: null, publication: { definition: { kind: 'FEATURES' } } },
    ])
    await endLapsedHybridContracts('venue', 'purchase')
    expect(execute).not.toHaveBeenCalled()
    expect(prismaMock.hybridContract.updateMany).toHaveBeenCalled()
  })

  // Coherencia B1 r1 #3: un plan v2 (`planId`) da su plan hasta su fin + 3 días. Ola r3 #5: y entonces lo cierra SÓLO el barrido (con su
  // «pasó a Gratis»); aquí ni en su gracia ni después. Un contrato clásico sigue cerrándose en su cancelAt, como hoy.
  it('(ola r3 #5) v2 plan contracts are never ended here, within or past their grace; classic contracts keep ending at cancelAt', async () => {
    const DIA = 86_400_000
    prismaMock.hybridContract.findMany.mockResolvedValue([
      {
        id: 'hc_v2_gracia',
        planId: 'PRO',
        cancelAt: new Date(Date.now() - DIA),
        planTier: null,
        publication: { definition: { kind: 'PLAN' } },
      },
      {
        id: 'hc_v2_vencido',
        planId: 'PRO',
        cancelAt: new Date(Date.now() - 3 * DIA - 60_000),
        planTier: null,
        publication: { definition: { kind: 'PLAN' } },
      },
      {
        id: 'hc_clasico',
        planId: null,
        cancelAt: new Date(Date.now() - DIA),
        planTier: null,
        publication: { definition: { kind: 'FEATURES' } },
      },
    ])
    await expect(endLapsedHybridContracts('venue', 'purchase')).resolves.toBe(1)
    expect(prismaMock.hybridContract.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: { in: ['hc_clasico'] } }) }),
    )
  })

  it('only v2 contracts still in their grace: nothing ends', async () => {
    prismaMock.hybridContract.findMany.mockResolvedValue([
      {
        id: 'hc_v2_gracia',
        planId: 'PRO',
        cancelAt: new Date(Date.now() - 60_000),
        planTier: null,
        publication: { definition: { kind: 'PLAN' } },
      },
    ])
    await expect(endLapsedHybridContracts('venue', 'purchase')).resolves.toBe(0)
    expect(prismaMock.hybridContract.updateMany).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
  })

  it('if the cap fails, the contract stays open for the next sweep', async () => {
    prismaMock.hybridContract.findMany.mockResolvedValue([
      { id: 'hc_plan', planTier: 'PREMIUM', publication: { definition: { kind: 'PLAN' } } },
    ])
    execute.mockRejectedValue(new Error('db down'))
    await expect(endLapsedHybridContracts('venue', 'purchase')).rejects.toThrow('db down')
    expect(prismaMock.hybridContract.updateMany).not.toHaveBeenCalled()
  })
})
