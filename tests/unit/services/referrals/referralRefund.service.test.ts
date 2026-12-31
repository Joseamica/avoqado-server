/**
 * referralRefund.service tests — Phase B3, Task 13 (single-discount era) →
 * Task 6 (rewritten around ReferralRewardGrant, spec §6).
 *
 * Closes the "void path" loop: when an Order linked to a QUALIFIED
 * Referral is refunded, the Referral is voided, the referrer's count
 * is decremented, and — if the tier drops — every ReferralRewardGrant
 * that referral's tier-crossing emitted is revoked per its own
 * `rewardType` + `status` (spec §6 table):
 *
 *   - PERCENT_COUPON: ISSUED + unredeemed → revoke (Discount + CouponCode
 *     deactivated, grant → REVOKED). REDEEMED (or a CouponRedemption
 *     already exists) → left alone; a stale ISSUED grant gets corrected
 *     to REDEEMED so the state stays truthful.
 *   - PERMANENT_DISCOUNT: usage is decided via `OrderDiscount` (NOT
 *     CouponRedemption). Never applied → deactivate + REVOKED. Already
 *     applied → STILL deactivate going forward (no retroactive clawback)
 *     AND grant → REVOKED with a reason mentioning "permanente" — it must
 *     never stay ISSUED.
 *   - FREE_PRODUCT: MANUAL_PENDING → REVOKED. MANUAL_FULFILLED → left alone.
 *
 * `ReferralTierUnlock` is NEVER deleted on refund (D11: a tier is earned
 * once per lifetime; refund revokes grants but never the unlock).
 *
 * Schema notes:
 *   - The 3-record reward bundle (Discount + CouponCode + CustomerDiscount)
 *     is deactivated via `active: false` on all three rows in a single
 *     transaction. Discount additionally records `deactivatedReason` and
 *     `deactivatedAt` for audit.
 *   - `isRewardRedeemed` queries CouponRedemption through the nested
 *     `couponCode.discountId` filter — Prisma resolves this via the
 *     `couponCode` relation on CouponRedemption.
 */

import {
  onOrderRefunded,
  isRewardRedeemed,
  revokeTierReward,
  revertReferralRewardForOrder,
  onOrderCancelled,
} from '@/services/referrals/referralRefund.service'
import prisma from '@/utils/prismaClient'
import logger from '@/config/logger'

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    $transaction: jest.fn(),
    // El refactor de la reversión toma un candado de fila (`SELECT ... FOR UPDATE`)
    // DENTRO de la transacción. Sin este miembro el mock lanza TypeError, el
    // try/catch del hook se lo traga y las 13 pruebas fallan con "Number of calls: 0"
    // — un fallo de FIXTURE que se leía como fallo de comportamiento.
    $queryRaw: jest.fn(),
    order: { findUnique: jest.fn() },
    // `aggregate` = lo cobrado de la venta: $100 de mercancía, una sola vez (hz:15ec4b14:D9).
    payment: { findMany: jest.fn(), aggregate: jest.fn(async () => ({ _sum: { amount: 100 } })) },
    referral: { findFirst: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
    customer: { update: jest.fn() },
    referralProgramConfig: { findUnique: jest.fn() },
    referralRewardGrant: { findMany: jest.fn(), update: jest.fn() },
    referralTierUnlock: { delete: jest.fn() },
    discount: { update: jest.fn() },
    customerDiscount: { updateMany: jest.fn() },
    couponCode: { updateMany: jest.fn() },
    couponRedemption: { findFirst: jest.fn() },
    orderDiscount: { findFirst: jest.fn() },
    activityLog: { create: jest.fn() },
  },
}))

const mockedPrisma = prisma as any
const mockedLogger = logger as any

/** Order that a refund has fully reversed — the default for the legacy suite. */
function fullyRefundedOrder() {
  mockedPrisma.order.findUnique.mockResolvedValue({
    id: 'o1',
    status: 'COMPLETED',
    paymentStatus: 'PAID',
    total: 100,
    tipAmount: 0,
  })
  mockedPrisma.payment.findMany.mockResolvedValue([{ amount: 100 }])
}

describe('isRewardRedeemed', () => {
  beforeEach(() => jest.clearAllMocks())
  it('returns true when a CouponRedemption exists for the Discount', async () => {
    mockedPrisma.couponRedemption.findFirst.mockResolvedValue({ id: 'red_1' })
    expect(await isRewardRedeemed('disc_1')).toBe(true)
  })
  it('returns false when no CouponRedemption exists', async () => {
    mockedPrisma.couponRedemption.findFirst.mockResolvedValue(null)
    expect(await isRewardRedeemed('disc_1')).toBe(false)
  })
})

describe('revokeTierReward', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockedPrisma.$transaction.mockImplementation(async (fn: any) => fn(mockedPrisma))
  })
  it('deactivates Discount, CouponCode, CustomerDiscount + reason + deactivatedAt', async () => {
    mockedPrisma.discount.update.mockResolvedValue({ id: 'disc_1' })
    mockedPrisma.couponCode.updateMany.mockResolvedValue({ count: 1 })
    mockedPrisma.customerDiscount.updateMany.mockResolvedValue({ count: 1 })
    await revokeTierReward('disc_1', 'TIER_REVERSED_BY_REFUND')
    expect(mockedPrisma.discount.update).toHaveBeenCalledWith({
      where: { id: 'disc_1' },
      data: expect.objectContaining({
        active: false,
        deactivatedReason: 'TIER_REVERSED_BY_REFUND',
        deactivatedAt: expect.any(Date),
      }),
    })
    expect(mockedPrisma.couponCode.updateMany).toHaveBeenCalledWith({
      where: { discountId: 'disc_1' },
      data: { active: false },
    })
    expect(mockedPrisma.customerDiscount.updateMany).toHaveBeenCalledWith({
      where: { discountId: 'disc_1' },
      data: { active: false },
    })
  })
})

describe('onOrderRefunded', () => {
  const baseReferral = {
    id: 'ref_1',
    status: 'QUALIFIED',
    referrerCustomerId: 'cust_ref',
  }
  const baseConfig = {
    tier1ReferralsRequired: 7,
    tier2ReferralsRequired: 12,
    tier3ReferralsRequired: 20,
  }

  beforeEach(() => {
    jest.clearAllMocks()
    mockedPrisma.$transaction.mockImplementation(async (fn: any) => fn(mockedPrisma))
    mockedPrisma.referralRewardGrant.findMany.mockResolvedValue([])
    fullyRefundedOrder()
  })

  it('does nothing when no QUALIFIED Referral exists for this order', async () => {
    mockedPrisma.referral.findFirst.mockResolvedValue(null)
    await onOrderRefunded({ orderId: 'o1', venueId: 'v1' })
    expect(mockedPrisma.referral.update).not.toHaveBeenCalled()
  })

  it('voids Referral and decrements referrer count', async () => {
    mockedPrisma.referral.findFirst.mockResolvedValue(baseReferral)
    mockedPrisma.customer.update.mockResolvedValue({
      id: 'cust_ref',
      referralCount: 6,
      referralTier: 'TIER_1',
    })
    mockedPrisma.referralProgramConfig.findUnique.mockResolvedValue(baseConfig)
    await onOrderRefunded({ orderId: 'o1', venueId: 'v1' })
    expect(mockedPrisma.referral.update).toHaveBeenCalledWith({
      where: { id: 'ref_1' },
      data: expect.objectContaining({
        status: 'VOID',
        voidReason: 'ORDER_REFUNDED',
      }),
    })
  })

  it('does not touch grants or ActivityLog when the tier does not drop', async () => {
    mockedPrisma.referral.findFirst.mockResolvedValue(baseReferral)
    mockedPrisma.customer.update.mockResolvedValue({
      id: 'cust_ref',
      referralCount: 8,
      referralTier: 'TIER_1', // stays TIER_1 even after decrement
    })
    mockedPrisma.referralProgramConfig.findUnique.mockResolvedValue(baseConfig)
    await onOrderRefunded({ orderId: 'o1', venueId: 'v1' })
    expect(mockedPrisma.referralRewardGrant.findMany).not.toHaveBeenCalled()
    expect(mockedPrisma.activityLog.create).not.toHaveBeenCalled()
  })

  describe('when the tier drops', () => {
    beforeEach(() => {
      mockedPrisma.referral.findFirst.mockResolvedValue(baseReferral)
      mockedPrisma.customer.update.mockResolvedValue({
        id: 'cust_ref',
        referralCount: 6,
        referralTier: 'TIER_1',
      })
      mockedPrisma.referralProgramConfig.findUnique.mockResolvedValue(baseConfig)
    })

    it('revokes an unredeemed PERCENT_COUPON grant', async () => {
      mockedPrisma.referralRewardGrant.findMany.mockResolvedValue([
        {
          id: 'grant_1',
          rewardType: 'PERCENT_COUPON',
          status: 'ISSUED',
          discountId: 'disc_1',
          couponCodeId: 'coupon_1',
        },
      ])
      mockedPrisma.couponRedemption.findFirst.mockResolvedValue(null) // not redeemed
      mockedPrisma.discount.update.mockResolvedValue({ id: 'disc_1' })
      mockedPrisma.couponCode.updateMany.mockResolvedValue({ count: 1 })
      mockedPrisma.customerDiscount.updateMany.mockResolvedValue({ count: 1 })

      await onOrderRefunded({ orderId: 'o1', venueId: 'v1' })

      // Grants must be scoped by customer + tier level — NOT by referralId
      // (a grant's referralId only records the ONE referral that triggered
      // the original unlock; the refunded order is usually a different one).
      expect(mockedPrisma.referralRewardGrant.findMany).toHaveBeenCalledWith({
        where: {
          customerId: 'cust_ref',
          tierLevel: { gt: 0 },
          status: { in: ['ISSUED', 'MANUAL_PENDING'] },
        },
      })
      expect(mockedPrisma.discount.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'disc_1' },
          data: expect.objectContaining({ active: false }),
        }),
      )
      expect(mockedPrisma.couponCode.updateMany).toHaveBeenCalledWith({
        where: { discountId: 'disc_1' },
        data: { active: false },
      })
      expect(mockedPrisma.referralRewardGrant.update).toHaveBeenCalledWith({
        where: { id: 'grant_1' },
        data: expect.objectContaining({ status: 'REVOKED', revokedAt: expect.any(Date) }),
      })
    })

    it('scopes the grant lookup by customerId + tierLevel, NOT by referralId, when the refunded order belongs to a DIFFERENT referral than the one that triggered the tier unlock (the common case)', async () => {
      // The referral being refunded (`ref_1`, referrerCustomerId 'cust_ref')
      // is NOT the referral that originally triggered the TIER_1 grant —
      // the grant below carries a completely different `referralId`
      // ('ref_TRIGGER', not 'ref_1'). A `where: { referralId: referral.id }`
      // lookup would return `[]` here and silently leave the reward alive.
      mockedPrisma.referralRewardGrant.findMany.mockResolvedValue([
        {
          id: 'grant_other_trigger',
          rewardType: 'PERCENT_COUPON',
          status: 'ISSUED',
          discountId: 'disc_other',
          couponCodeId: 'coupon_other',
          referralId: 'ref_TRIGGER',
        },
      ])
      mockedPrisma.couponRedemption.findFirst.mockResolvedValue(null)
      mockedPrisma.discount.update.mockResolvedValue({ id: 'disc_other' })
      mockedPrisma.couponCode.updateMany.mockResolvedValue({ count: 1 })
      mockedPrisma.customerDiscount.updateMany.mockResolvedValue({ count: 1 })

      await onOrderRefunded({ orderId: 'o1', venueId: 'v1' })

      // Assert the WHERE clause itself — the fix must query by customer +
      // tier level, never by referralId.
      expect(mockedPrisma.referralRewardGrant.findMany).toHaveBeenCalledWith({
        where: {
          customerId: 'cust_ref',
          tierLevel: { gt: 0 },
          status: { in: ['ISSUED', 'MANUAL_PENDING'] },
        },
      })
      const callArgs = mockedPrisma.referralRewardGrant.findMany.mock.calls[0][0]
      expect(callArgs.where).not.toHaveProperty('referralId')

      // And the grant — despite belonging to a different referralId — must
      // still get revoked, because it belongs to the same customer and its
      // tier level is no longer supported by the (lowered) referralCount.
      expect(mockedPrisma.discount.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'disc_other' }, data: expect.objectContaining({ active: false }) }),
      )
      expect(mockedPrisma.referralRewardGrant.update).toHaveBeenCalledWith({
        where: { id: 'grant_other_trigger' },
        data: expect.objectContaining({ status: 'REVOKED', revokedAt: expect.any(Date) }),
      })
    })

    it('does NOT revoke a REDEEMED coupon grant', async () => {
      mockedPrisma.referralRewardGrant.findMany.mockResolvedValue([
        {
          id: 'grant_1',
          rewardType: 'PERCENT_COUPON',
          status: 'REDEEMED',
          discountId: 'disc_1',
          couponCodeId: 'coupon_1',
        },
      ])
      await onOrderRefunded({ orderId: 'o1', venueId: 'v1' })
      expect(mockedPrisma.discount.update).not.toHaveBeenCalled()
      expect(mockedPrisma.referralRewardGrant.update).not.toHaveBeenCalled()
    })

    it('self-heals a stale ISSUED coupon grant to REDEEMED when a CouponRedemption already exists', async () => {
      mockedPrisma.referralRewardGrant.findMany.mockResolvedValue([
        {
          id: 'grant_1',
          rewardType: 'PERCENT_COUPON',
          status: 'ISSUED',
          discountId: 'disc_1',
          couponCodeId: 'coupon_1',
        },
      ])
      mockedPrisma.couponRedemption.findFirst.mockResolvedValue({ id: 'red_1' }) // already redeemed
      await onOrderRefunded({ orderId: 'o1', venueId: 'v1' })
      expect(mockedPrisma.discount.update).not.toHaveBeenCalled()
      expect(mockedPrisma.referralRewardGrant.update).toHaveBeenCalledWith({
        where: { id: 'grant_1' },
        data: { status: 'REDEEMED' },
      })
    })

    it('revokes a never-applied PERMANENT_DISCOUNT grant', async () => {
      mockedPrisma.referralRewardGrant.findMany.mockResolvedValue([
        {
          id: 'grant_2',
          rewardType: 'PERMANENT_DISCOUNT',
          status: 'ISSUED',
          discountId: 'disc_2',
          couponCodeId: null,
        },
      ])
      mockedPrisma.orderDiscount.findFirst.mockResolvedValue(null) // never applied
      mockedPrisma.discount.update.mockResolvedValue({ id: 'disc_2' })
      mockedPrisma.couponCode.updateMany.mockResolvedValue({ count: 0 })
      mockedPrisma.customerDiscount.updateMany.mockResolvedValue({ count: 1 })

      await onOrderRefunded({ orderId: 'o1', venueId: 'v1' })

      expect(mockedPrisma.referralRewardGrant.findMany).toHaveBeenCalledWith({
        where: {
          customerId: 'cust_ref',
          tierLevel: { gt: 0 },
          status: { in: ['ISSUED', 'MANUAL_PENDING'] },
        },
      })
      expect(mockedPrisma.orderDiscount.findFirst).toHaveBeenCalledWith({ where: { discountId: 'disc_2' } })
      expect(mockedPrisma.discount.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'disc_2' }, data: expect.objectContaining({ active: false }) }),
      )
      expect(mockedPrisma.customerDiscount.updateMany).toHaveBeenCalledWith({
        where: { discountId: 'disc_2' },
        data: { active: false },
      })
      expect(mockedPrisma.referralRewardGrant.update).toHaveBeenCalledWith({
        where: { id: 'grant_2' },
        data: expect.objectContaining({ status: 'REVOKED' }),
      })
    })

    it('marks an already-applied PERMANENT_DISCOUNT grant REVOKED (no clawback)', async () => {
      mockedPrisma.referralRewardGrant.findMany.mockResolvedValue([
        {
          id: 'grant_2',
          rewardType: 'PERMANENT_DISCOUNT',
          status: 'ISSUED',
          discountId: 'disc_2',
          couponCodeId: null,
        },
      ])
      mockedPrisma.orderDiscount.findFirst.mockResolvedValue({ id: 'od1' } as any) // ya aplicado
      mockedPrisma.discount.update.mockResolvedValue({ id: 'disc_2' })
      mockedPrisma.couponCode.updateMany.mockResolvedValue({ count: 0 })
      mockedPrisma.customerDiscount.updateMany.mockResolvedValue({ count: 1 })

      await onOrderRefunded({ orderId: 'o1', venueId: 'v1' })

      // No retroactive clawback: the historical OrderDiscount is never touched.
      expect(mockedPrisma.orderDiscount.findFirst).toHaveBeenCalled()
      // But the Discount IS deactivated going forward...
      expect(mockedPrisma.discount.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'disc_2' }, data: expect.objectContaining({ active: false }) }),
      )
      // ...and the grant must NEVER be left ISSUED — always REVOKED, state must not lie.
      expect(mockedPrisma.referralRewardGrant.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'grant_2' },
          data: expect.objectContaining({ status: 'REVOKED', revokeReason: expect.stringContaining('permanente') }),
        }),
      )
    })

    it('revokes a MANUAL_PENDING FREE_PRODUCT grant', async () => {
      mockedPrisma.referralRewardGrant.findMany.mockResolvedValue([
        {
          id: 'grant_3',
          rewardType: 'FREE_PRODUCT',
          status: 'MANUAL_PENDING',
          discountId: null,
          couponCodeId: null,
        },
      ])
      await onOrderRefunded({ orderId: 'o1', venueId: 'v1' })
      expect(mockedPrisma.referralRewardGrant.update).toHaveBeenCalledWith({
        where: { id: 'grant_3' },
        data: expect.objectContaining({ status: 'REVOKED' }),
      })
    })

    it('does NOT revoke a MANUAL_FULFILLED FREE_PRODUCT grant', async () => {
      mockedPrisma.referralRewardGrant.findMany.mockResolvedValue([
        {
          id: 'grant_3',
          rewardType: 'FREE_PRODUCT',
          status: 'MANUAL_FULFILLED',
          discountId: null,
          couponCodeId: null,
        },
      ])
      await onOrderRefunded({ orderId: 'o1', venueId: 'v1' })
      expect(mockedPrisma.referralRewardGrant.update).not.toHaveBeenCalled()
    })

    it('does not delete the ReferralTierUnlock on refund', async () => {
      mockedPrisma.referralRewardGrant.findMany.mockResolvedValue([])
      await onOrderRefunded({ orderId: 'o1', venueId: 'v1' })
      expect(mockedPrisma.referralTierUnlock.delete).not.toHaveBeenCalled()
    })

    it('handles multiple grants of different types in the same tier crossing', async () => {
      mockedPrisma.referralRewardGrant.findMany.mockResolvedValue([
        { id: 'grant_1', rewardType: 'PERCENT_COUPON', status: 'ISSUED', discountId: 'disc_1', couponCodeId: 'coupon_1' },
        { id: 'grant_2', rewardType: 'PERMANENT_DISCOUNT', status: 'ISSUED', discountId: 'disc_2', couponCodeId: null },
        { id: 'grant_3', rewardType: 'FREE_PRODUCT', status: 'MANUAL_PENDING', discountId: null, couponCodeId: null },
      ])
      mockedPrisma.couponRedemption.findFirst.mockResolvedValue(null)
      mockedPrisma.orderDiscount.findFirst.mockResolvedValue(null)
      mockedPrisma.discount.update.mockResolvedValue({ id: 'disc_x' })
      mockedPrisma.couponCode.updateMany.mockResolvedValue({ count: 1 })
      mockedPrisma.customerDiscount.updateMany.mockResolvedValue({ count: 1 })

      await onOrderRefunded({ orderId: 'o1', venueId: 'v1' })

      expect(mockedPrisma.referralRewardGrant.findMany).toHaveBeenCalledWith({
        where: {
          customerId: 'cust_ref',
          tierLevel: { gt: 0 },
          status: { in: ['ISSUED', 'MANUAL_PENDING'] },
        },
      })
      expect(mockedPrisma.referralRewardGrant.update).toHaveBeenCalledTimes(3)
      expect(mockedPrisma.activityLog.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            data: expect.objectContaining({
              revokedGrantIds: expect.arrayContaining(['grant_1', 'grant_2', 'grant_3']),
            }),
          }),
        }),
      )
    })
  })
})

/**
 * Founder decision 2026-08-18 (market comparison in question 3 of
 * `inv-decisiones-B-report.md`): the reward is released on the first
 * completed payment and REVERSED if that qualifying sale is cancelled or
 * fully refunded. A PARTIAL refund does NOT reverse it — Booksy only stops
 * charging for a visit that did not happen, it does not claw back a visit
 * that happened and was partly discounted.
 */
describe('revertReferralRewardForOrder', () => {
  const baseReferral = { id: 'ref_1', status: 'QUALIFIED', referrerCustomerId: 'cust_ref' }
  const baseConfig = { tier1ReferralsRequired: 7, tier2ReferralsRequired: 12, tier3ReferralsRequired: 20 }

  beforeEach(() => {
    jest.clearAllMocks()
    mockedPrisma.$transaction.mockImplementation(async (fn: any) => fn(mockedPrisma))
    mockedPrisma.referralRewardGrant.findMany.mockResolvedValue([])
    mockedPrisma.referral.findFirst.mockResolvedValue(baseReferral)
    mockedPrisma.customer.update.mockResolvedValue({ id: 'cust_ref', referralCount: 6, referralTier: 'TIER_1' })
    mockedPrisma.referralProgramConfig.findUnique.mockResolvedValue(baseConfig)
  })

  it('does NOT revert on a PARTIAL refund', async () => {
    mockedPrisma.order.findUnique.mockResolvedValue({ id: 'o1', status: 'COMPLETED', paymentStatus: 'PARTIAL', total: 100, tipAmount: 0 })
    mockedPrisma.payment.findMany.mockResolvedValue([{ amount: 40 }])

    await revertReferralRewardForOrder({ orderId: 'o1', venueId: 'v1', reason: 'ORDER_REFUNDED' })

    expect(mockedPrisma.referral.update).not.toHaveBeenCalled()
    expect(mockedPrisma.customer.update).not.toHaveBeenCalled()
  })

  it('reverts once the cumulative refunds cover the merchandise total', async () => {
    mockedPrisma.order.findUnique.mockResolvedValue({ id: 'o1', status: 'COMPLETED', paymentStatus: 'PAID', total: 100, tipAmount: 0 })
    mockedPrisma.payment.findMany.mockResolvedValue([{ amount: 60 }, { amount: 40 }])

    await revertReferralRewardForOrder({ orderId: 'o1', venueId: 'v1', reason: 'ORDER_REFUNDED' })

    expect(mockedPrisma.referral.update).toHaveBeenCalledWith({
      where: { id: 'ref_1' },
      data: expect.objectContaining({ status: 'VOID', voidReason: 'ORDER_REFUNDED' }),
    })
  })

  it('compares against MERCHANDISE, not the tip-inclusive total', async () => {
    // Same trap `crossedFullRefundThreshold` documents for restock: refunds
    // only ever sum the sale part, so an order with a tip would never cross
    // a total-with-tip threshold and the reward would survive forever.
    mockedPrisma.order.findUnique.mockResolvedValue({ id: 'o1', status: 'COMPLETED', paymentStatus: 'PAID', total: 115, tipAmount: 15 })
    mockedPrisma.payment.findMany.mockResolvedValue([{ amount: 100 }])

    await revertReferralRewardForOrder({ orderId: 'o1', venueId: 'v1', reason: 'ORDER_REFUNDED' })

    expect(mockedPrisma.referral.update).toHaveBeenCalled()
  })

  it('reverts a CANCELLED order even with no refund payments, tagging the caller reason', async () => {
    mockedPrisma.order.findUnique.mockResolvedValue({ id: 'o1', status: 'CANCELLED', paymentStatus: 'PENDING', total: 100, tipAmount: 0 })
    mockedPrisma.payment.findMany.mockResolvedValue([])

    await revertReferralRewardForOrder({ orderId: 'o1', venueId: 'v1', reason: 'ORDER_CANCELLED' })

    expect(mockedPrisma.referral.update).toHaveBeenCalledWith({
      where: { id: 'ref_1' },
      data: expect.objectContaining({ status: 'VOID', voidReason: 'ORDER_CANCELLED' }),
    })
  })

  it('is idempotent — a second call finds no QUALIFIED referral and no-ops', async () => {
    mockedPrisma.order.findUnique.mockResolvedValue({ id: 'o1', status: 'CANCELLED', paymentStatus: 'PENDING', total: 100, tipAmount: 0 })
    mockedPrisma.payment.findMany.mockResolvedValue([])
    // Two reads per pass: the cheap pre-check, then the one inside the tx.
    // After the first pass the referral is VOID, so every later read misses.
    mockedPrisma.referral.findFirst
      .mockResolvedValueOnce(baseReferral) // pass 1 — pre-check
      .mockResolvedValueOnce(baseReferral) // pass 1 — inside the transaction
      .mockResolvedValue(null) // pass 2 onwards — already voided

    await revertReferralRewardForOrder({ orderId: 'o1', venueId: 'v1', reason: 'ORDER_CANCELLED' })
    await revertReferralRewardForOrder({ orderId: 'o1', venueId: 'v1', reason: 'ORDER_CANCELLED' })

    expect(mockedPrisma.referral.update).toHaveBeenCalledTimes(1)
    // Contar actualizaciones no bastaba (Codex, 10-sep): la segunda pasada no debe ni ABRIR la
    // transacción — sin referido vivo no hay nada que revertir ni candado que tomar.
    expect(mockedPrisma.$transaction).toHaveBeenCalledTimes(1)
  })

  it('una venta SIN referido no abre transacción ni toma el candado de la orden', async () => {
    mockedPrisma.referral.findFirst.mockResolvedValue(null)
    await revertReferralRewardForOrder({ orderId: 'o-sin-referido', venueId: 'v1', reason: 'ORDER_REFUNDED' })
    expect(mockedPrisma.$transaction).not.toHaveBeenCalled()
    expect(mockedPrisma.$queryRaw).not.toHaveBeenCalled()
    expect(mockedPrisma.referral.update).not.toHaveBeenCalled()
  })

  it('NEVER throws when the reversal fails — a refund/cancel must not die because of the referral hook', async () => {
    mockedPrisma.order.findUnique.mockRejectedValue(new Error('db down'))

    await expect(revertReferralRewardForOrder({ orderId: 'o1', venueId: 'v1', reason: 'ORDER_REFUNDED' })).resolves.toBeUndefined()
    // Greppable trail: swallowing without a log is how a reward silently
    // survives a refund and nobody ever finds out.
    expect(mockedLogger.error).toHaveBeenCalledWith(expect.stringContaining('[referral]'), expect.objectContaining({ orderId: 'o1' }))
  })

  it('does not touch the order when it no longer exists in this venue (tenant-scoped read)', async () => {
    mockedPrisma.order.findUnique.mockResolvedValue(null)

    await revertReferralRewardForOrder({ orderId: 'o1', venueId: 'v1', reason: 'ORDER_REFUNDED' })

    expect(mockedPrisma.order.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'o1', venueId: 'v1' } }))
    expect(mockedPrisma.referral.update).not.toHaveBeenCalled()
  })
})

describe('onOrderCancelled', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockedPrisma.referral.updateMany.mockResolvedValue({ count: 1 })
    mockedPrisma.referral.findFirst.mockResolvedValue(null)
  })

  it('anula (VOID) los referidos PENDING atados a la orden cancelada, con la razón ORDER_CANCELLED', async () => {
    await onOrderCancelled({ orderId: 'o-cancelada', venueId: 'v1' })

    expect(mockedPrisma.referral.updateMany).toHaveBeenCalledTimes(1)
    const call = mockedPrisma.referral.updateMany.mock.calls[0][0]
    expect(call.where).toEqual({ qualifyingOrderId: 'o-cancelada', venueId: 'v1', status: 'PENDING' })
    expect(call.data.status).toBe('VOID')
    expect(call.data.voidReason).toBe('ORDER_CANCELLED')
    expect(call.data.voidedAt).toBeInstanceOf(Date)
  })

  it('además intenta la reversa del premio (defensa en profundidad): consulta el QUALIFIED de esa orden', async () => {
    // Prepara el estado que pretende medir: la orden YA está cancelada (la política de reversión la
    // relee dentro de la transacción) y hay un referido vivo que la pre-comprobación encuentra.
    mockedPrisma.order.findUnique.mockResolvedValue({
      id: 'o-cancelada',
      status: 'CANCELLED',
      paymentStatus: 'PENDING',
      total: 100,
      tipAmount: 0,
    })
    mockedPrisma.referral.findFirst.mockResolvedValueOnce({ id: 'ref-viva', status: 'QUALIFIED' })
    mockedPrisma.$transaction.mockImplementation(async (fn: any) => fn(mockedPrisma))
    await onOrderCancelled({ orderId: 'o-cancelada', venueId: 'v1' })

    expect(mockedPrisma.referral.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { qualifyingOrderId: 'o-cancelada', venueId: 'v1', status: 'QUALIFIED' } }),
    )
  })

  it('nunca lanza aunque la DB falle: la cancelación no se cae por el referido', async () => {
    mockedPrisma.referral.updateMany.mockRejectedValue(new Error('db caída'))

    await expect(onOrderCancelled({ orderId: 'o-cancelada', venueId: 'v1' })).resolves.toBeUndefined()
    expect(mockedLogger.error).toHaveBeenCalled()
  })
})
