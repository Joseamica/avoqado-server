/**
 * Referral Program — end-to-end integration tests.
 *
 * Codifies the Phase B Part 3 smoke flow as a Jest integration suite.
 * The suite creates and removes its own organization, venue, and staff
 * fixtures so it also runs on a clean `prisma migrate deploy` database.
 *
 * Test customers are tagged via two safe identifiers:
 *   - referralCode prefix `TESTSMOKE-` (so cleanup never touches real data)
 *   - phone prefix `5599999`             (catch unreferred test customers too)
 *
 * Order cleanup is scoped to the fixture venue and the `TEST-REF-` prefix.
 */

import prisma from '@/utils/prismaClient'
import { activateReferralProgram } from '@/services/referrals/referralProgram.service'
import {
  captureReferral,
  forceOverrideReferral,
  manualVoidReferral,
  validateReferralCode,
} from '@/services/referrals/referralCapture.service'
import { onOrderPaid } from '@/services/referrals/referralQualification.service'
import { registrarReferidoDeLaVenta } from '@/services/referrals/referidoDeLaVenta'
import { onOrderRefunded } from '@/services/referrals/referralRefund.service'
// The referrer's tier reward is a plain CouponCode, so it must redeem through
// Avoqado's EXISTING coupon engine — no referral-specific redemption code.
import { validateCouponCode, recordCouponRedemption } from '@/services/dashboard/coupon.dashboard.service'
import { cleanupReferralFixtureData, ReferralFixtureIds, teardownReferralFixture } from '../../__helpers__/referral-fixture-cleanup'

jest.setTimeout(60000)

describe('Referral Program — end-to-end integration', () => {
  let venueId: string
  let organizationId: string
  let waiterStaffVenueId: string
  let managerStaffVenueId: string
  const fixtureStaffIds: string[] = []
  const fixtureIds: ReferralFixtureIds = {
    venueId: undefined,
    organizationId: undefined,
    staffIds: fixtureStaffIds,
  }
  const fixtureKey = `${process.pid}-${Date.now()}`

  async function cleanup() {
    await cleanupReferralFixtureData(prisma, fixtureIds.venueId)
  }

  beforeAll(async () => {
    // Fail fast if the DB is missing fields added by the referral migration.
    const cols = await prisma.$queryRaw<{ column_name: string }[]>`
      SELECT column_name FROM information_schema.columns
       WHERE table_name = 'Discount' AND column_name = 'source'
    `
    if (cols.length === 0) {
      throw new Error('Connected test DB is missing Discount.source. Run prisma migrate deploy before integration tests.')
    }

    const organization = await prisma.organization.create({
      data: {
        name: `Referral Integration ${fixtureKey}`,
        slug: `referral-integration-${fixtureKey}`,
        email: `referrals-${fixtureKey}@example.test`,
        phone: '5500000000',
      },
    })
    organizationId = organization.id
    fixtureIds.organizationId = organization.id

    const venue = await prisma.venue.create({
      data: {
        organizationId,
        name: `Referral Integration ${fixtureKey}`,
        slug: `referral-integration-${fixtureKey}`,
      },
    })
    venueId = venue.id
    fixtureIds.venueId = venue.id

    for (const [index, role] of ['WAITER', 'MANAGER'].entries()) {
      const staff = await prisma.staff.create({
        data: {
          email: `task1-referrals-${fixtureKey}-${index}@example.test`,
          firstName: index === 0 ? 'Waiter' : 'Manager',
          lastName: 'Integration',
        },
      })
      fixtureStaffIds.push(staff.id)
      await prisma.staffOrganization.create({
        data: { staffId: staff.id, organizationId },
      })
      const staffVenue = await prisma.staffVenue.create({
        data: { staffId: staff.id, venueId, role: role as 'WAITER' | 'MANAGER' },
      })
      if (index === 0) {
        waiterStaffVenueId = staffVenue.id
      } else {
        managerStaffVenueId = staffVenue.id
      }
    }
  })

  beforeEach(async () => {
    await cleanup()
  })

  afterAll(async () => {
    await teardownReferralFixture(prisma, fixtureIds)
  })

  it('happy path: activate → capture → pay → TIER_1 unlock → reward emitted', async () => {
    await activateReferralProgram({
      venueId,
      newCustomerDiscountPercent: 10,
      tier1ReferralsRequired: 1, // tier-up immediately on first qualified referral
      tier2ReferralsRequired: 2,
      tier3ReferralsRequired: 3,
      // NEW config API (Task 3): rewards are configured via `tiers`, not
      // the deprecated flat `tier{N}RewardPercent` fields — those are
      // type-compat only and are never written/read by the service anymore.
      tiers: [
        { tierLevel: 1, rewardType: 'PERCENT_COUPON', rewardPercent: 15 },
        { tierLevel: 2, rewardType: 'PERCENT_COUPON', rewardPercent: 20 },
        { tierLevel: 3, rewardType: 'PERCENT_COUPON', rewardPercent: 25 },
      ],
      rewardCouponExpiryDays: 90,
      codePrefix: 'TESTSMOKE',
    })

    const referrer = await prisma.customer.create({
      data: {
        venueId,
        firstName: 'Jose',
        lastName: 'Test',
        phone: '5599999001',
        referralCode: 'TESTSMOKE-JOSE001',
      },
    })
    const newCustomer = await prisma.customer.create({
      data: { venueId, firstName: 'María', lastName: 'Test', phone: '5599999002' },
    })

    // Capture BEFORE Order creation — EXISTING_CUSTOMER check counts any
    // prior Order, so creating the order first would block the capture.
    const referral = await captureReferral({
      venueId,
      referralCode: 'TESTSMOKE-JOSE001',
      newCustomerId: newCustomer.id,
      capturedByStaffVenueId: waiterStaffVenueId,
    })
    expect(referral.status).toBe('PENDING')

    // Now create the order and link the referral to it.
    const order = await prisma.order.create({
      data: {
        venueId,
        customerId: newCustomer.id,
        orderNumber: `TEST-REF-HAPPY-${Date.now()}`,
        status: 'PENDING',
        subtotal: 500,
        taxAmount: 80,
        total: 580,
        paidAmount: 0,
        remainingBalance: 580,
        discountAmount: 0,
        tipAmount: 0,
      },
    })
    await prisma.referral.update({
      where: { id: referral.id },
      data: { qualifyingOrderId: order.id },
    })

    // Simulate the payment-settled webhook hand-off.
    await prisma.order.update({
      where: { id: order.id },
      // Simula el cobro que CIERRA la cuenta, no sólo el cierre operativo:
      // `onOrderPaid` relee la orden y aborta si no quedó PAGADA (guardia de
      // estado). Marcar sólo `status: 'COMPLETED'` dejaba la orden en
      // paidAmount 0 / remainingBalance 580 — un estado que ningún camino de
      // cobro real produce, y con el que el referido NO debe calificar.
      data: { status: 'COMPLETED', paymentStatus: 'PAID', paidAmount: 580, remainingBalance: 0 },
    })
    await onOrderPaid({ orderId: order.id, venueId })

    const qualified = await prisma.referral.findUnique({ where: { id: referral.id } })
    expect(qualified?.status).toBe('QUALIFIED')
    expect(qualified?.qualifiedAt).toBeTruthy()
    expect(qualified?.rewardDiscountId).toBeTruthy()

    const updatedReferrer = await prisma.customer.findUnique({ where: { id: referrer.id } })
    expect(updatedReferrer?.referralCount).toBe(1)
    expect(updatedReferrer?.referralTier).toBe('TIER_1')

    const discount = await prisma.discount.findUnique({
      where: { id: qualified!.rewardDiscountId! },
    })
    expect(discount?.source).toBe('REFERRAL_TIER')
    expect(Number(discount?.value)).toBe(15)
    expect(discount?.active).toBe(true)

    const couponCode = await prisma.couponCode.findFirst({
      where: { discountId: qualified!.rewardDiscountId! },
    })
    // Prefix is normalized + capped at 8 chars to stay consistent with the
    // customer-code generator (normalizeVenuePrefix). 'TESTSMOKE' (9) → 'TESTSMOK'.
    // Real venue prefixes are ≤8 ('MINDFORM', 'AVOQADOW') so they pass through whole.
    expect(couponCode?.code).toMatch(/^TESTSMOK-TIER1-/)
    expect(couponCode?.active).toBe(true)

    const customerDiscount = await prisma.customerDiscount.findFirst({
      where: { discountId: qualified!.rewardDiscountId! },
    })
    expect(customerDiscount?.customerId).toBe(referrer.id)
    expect(customerDiscount?.active).toBe(true)

    // Per-test order cleanup — avoid leaving Order rows around.
    await prisma.order.delete({ where: { id: order.id } })
  })

  it('redeem cycle: referrer USES the earned tier coupon → 15% applies, redemption recorded, double-use blocked', async () => {
    // ── Earn the reward (capture → pay → tier-up) ─────────────────────────
    await activateReferralProgram({
      venueId,
      newCustomerDiscountPercent: 10,
      tier1ReferralsRequired: 1,
      tier2ReferralsRequired: 2,
      tier3ReferralsRequired: 3,
      // NEW config API (Task 3): rewards are configured via `tiers`, not
      // the deprecated flat `tier{N}RewardPercent` fields — those are
      // type-compat only and are never written/read by the service anymore.
      tiers: [
        { tierLevel: 1, rewardType: 'PERCENT_COUPON', rewardPercent: 15 },
        { tierLevel: 2, rewardType: 'PERCENT_COUPON', rewardPercent: 20 },
        { tierLevel: 3, rewardType: 'PERCENT_COUPON', rewardPercent: 25 },
      ],
      rewardCouponExpiryDays: 90,
      codePrefix: 'TESTSMOKE',
    })

    const referrer = await prisma.customer.create({
      data: { venueId, firstName: 'Jose', lastName: 'Test', phone: '5599999011', referralCode: 'TESTSMOKE-JOSE011' },
    })
    const newCustomer = await prisma.customer.create({
      data: { venueId, firstName: 'María', lastName: 'Test', phone: '5599999012' },
    })

    const referral = await captureReferral({
      venueId,
      referralCode: 'TESTSMOKE-JOSE011',
      newCustomerId: newCustomer.id,
      capturedByStaffVenueId: waiterStaffVenueId,
    })
    const referredOrder = await prisma.order.create({
      data: {
        venueId,
        customerId: newCustomer.id,
        orderNumber: `TEST-REF-EARN-${Date.now()}`,
        status: 'PENDING',
        subtotal: 500,
        taxAmount: 0,
        total: 500,
        paidAmount: 0,
        remainingBalance: 500,
        discountAmount: 0,
        tipAmount: 0,
      },
    })
    await prisma.referral.update({ where: { id: referral.id }, data: { qualifyingOrderId: referredOrder.id } })
    await prisma.order.update({
      where: { id: referredOrder.id },
      // Simula el cobro que CIERRA la cuenta, no sólo el cierre operativo:
      // `onOrderPaid` relee la orden y aborta si no quedó PAGADA (guardia de
      // estado). Marcar sólo `status: 'COMPLETED'` dejaba la orden en
      // paidAmount 0 / remainingBalance 500 — un estado que ningún camino de
      // cobro real produce, y con el que el referido NO debe calificar.
      data: { status: 'COMPLETED', paymentStatus: 'PAID', paidAmount: 500, remainingBalance: 0 },
    })
    await onOrderPaid({ orderId: referredOrder.id, venueId })

    const qualified = await prisma.referral.findUnique({ where: { id: referral.id } })
    const tierCoupon = await prisma.couponCode.findFirst({
      where: { discountId: qualified!.rewardDiscountId! },
    })
    expect(tierCoupon).toBeTruthy()
    expect(tierCoupon!.currentUses).toBe(0)

    // ── Redeem the reward (referrer makes a NEW purchase) ─────────────────
    const redeemOrder = await prisma.order.create({
      data: {
        venueId,
        customerId: referrer.id,
        orderNumber: `TEST-REF-REDEEM-${Date.now()}`,
        status: 'PENDING',
        subtotal: 500,
        taxAmount: 0,
        total: 500,
        paidAmount: 0,
        remainingBalance: 500,
        discountAmount: 0,
        tipAmount: 0,
      },
    })

    // 1. Validate through Avoqado's REAL coupon engine — must accept our coupon.
    const validation = await validateCouponCode(venueId, tierCoupon!.code, 500, referrer.id)
    expect(validation.valid).toBe(true)
    expect(validation.coupon?.discount.type).toBe('PERCENTAGE')
    expect(Number(validation.coupon?.discount.value)).toBe(15)

    // 2. Apply the 15% + record the redemption (what checkout/payment does).
    const amountSaved = 500 * 0.15 // 75
    await prisma.order.update({
      where: { id: redeemOrder.id },
      data: { discountAmount: amountSaved, total: 500 - amountSaved, remainingBalance: 500 - amountSaved },
    })
    await recordCouponRedemption(venueId, tierCoupon!.id, redeemOrder.id, amountSaved, referrer.id)

    const settled = await prisma.order.findUnique({ where: { id: redeemOrder.id } })
    expect(Number(settled?.discountAmount)).toBe(75)
    expect(Number(settled?.total)).toBe(425)

    const afterUse = await prisma.couponCode.findUnique({ where: { id: tierCoupon!.id } })
    expect(afterUse?.currentUses).toBe(1)

    const redemption = await prisma.couponRedemption.findUnique({ where: { orderId: redeemOrder.id } })
    expect(redemption).toBeTruthy()
    expect(Number(redemption?.amountSaved)).toBe(75)
    expect(redemption?.customerId).toBe(referrer.id)

    // 3. Single-use enforcement — a second redeem attempt must be rejected.
    const secondAttempt = await validateCouponCode(venueId, tierCoupon!.code, 500, referrer.id)
    expect(secondAttempt.valid).toBe(false)
    expect(secondAttempt.errorCode).toBe('USAGE_LIMIT')

    // Cleanup the two orders (redemption row cascades via cleanup()).
    await prisma.couponRedemption.deleteMany({ where: { orderId: redeemOrder.id } })
    await prisma.order.delete({ where: { id: redeemOrder.id } })
    await prisma.order.delete({ where: { id: referredOrder.id } })
  })

  it('refund flow: tier drops, reward revoked when unredeemed', async () => {
    await activateReferralProgram({
      venueId,
      newCustomerDiscountPercent: 10,
      tier1ReferralsRequired: 1,
      tier2ReferralsRequired: 2,
      tier3ReferralsRequired: 3,
      // NEW config API (Task 3): rewards are configured via `tiers`, not
      // the deprecated flat `tier{N}RewardPercent` fields — those are
      // type-compat only and are never written/read by the service anymore.
      tiers: [
        { tierLevel: 1, rewardType: 'PERCENT_COUPON', rewardPercent: 15 },
        { tierLevel: 2, rewardType: 'PERCENT_COUPON', rewardPercent: 20 },
        { tierLevel: 3, rewardType: 'PERCENT_COUPON', rewardPercent: 25 },
      ],
      rewardCouponExpiryDays: 90,
      codePrefix: 'TESTSMOKE',
    })

    const referrer = await prisma.customer.create({
      data: {
        venueId,
        firstName: 'Jose',
        lastName: 'Test',
        phone: '5599999003',
        referralCode: 'TESTSMOKE-JOSE003',
      },
    })
    const newCustomer = await prisma.customer.create({
      data: { venueId, firstName: 'María', lastName: 'Test', phone: '5599999004' },
    })

    const ref = await captureReferral({
      venueId,
      referralCode: 'TESTSMOKE-JOSE003',
      newCustomerId: newCustomer.id,
      capturedByStaffVenueId: waiterStaffVenueId,
    })
    const order = await prisma.order.create({
      data: {
        venueId,
        customerId: newCustomer.id,
        orderNumber: `TEST-REF-REFUND-${Date.now()}`,
        status: 'PENDING',
        subtotal: 500,
        taxAmount: 80,
        total: 580,
        paidAmount: 0,
        remainingBalance: 580,
        discountAmount: 0,
        tipAmount: 0,
      },
    })
    await prisma.referral.update({
      where: { id: ref.id },
      data: { qualifyingOrderId: order.id },
    })
    await prisma.order.update({
      where: { id: order.id },
      // Simula el cobro que CIERRA la cuenta, no sólo el cierre operativo:
      // `onOrderPaid` relee la orden y aborta si no quedó PAGADA (guardia de
      // estado). Marcar sólo `status: 'COMPLETED'` dejaba la orden en
      // paidAmount 0 / remainingBalance 580 — un estado que ningún camino de
      // cobro real produce, y con el que el referido NO debe calificar.
      data: { status: 'COMPLETED', paymentStatus: 'PAID', paidAmount: 580, remainingBalance: 0 },
    })
    await onOrderPaid({ orderId: order.id, venueId })

    // Pre-refund sanity check: referrer is at TIER_1.
    const preRefundRefer = await prisma.customer.findUnique({ where: { id: referrer.id } })
    expect(preRefundRefer?.referralTier).toBe('TIER_1')

    // El reembolso de verdad, no sólo el aviso. Desde f7e2696e la reversa ocurre SOLO si la
    // venta se devolvió COMPLETA, y eso `isOrderFullyReversed` lo decide leyendo los `Payment`
    // de tipo REFUND de la orden — no el hecho de que alguien llame al hook. Los dos caminos
    // reales (dashboard y TPV) crean ese pago ANTES de avisar; el test tiene que hacer lo mismo
    // o estaría midiendo un reembolso que nunca ocurrió.
    await prisma.payment.create({
      data: {
        venueId,
        orderId: order.id,
        amount: -580, // negativo, como todo reembolso
        method: 'CASH',
        status: 'COMPLETED',
        type: 'REFUND',
        feePercentage: 0,
        feeAmount: 0,
        netAmount: -580,
      },
    })

    // Refund — should reverse tier + revoke unredeemed reward bundle.
    await onOrderRefunded({ orderId: order.id, venueId })

    const voided = await prisma.referral.findUnique({ where: { id: ref.id } })
    expect(voided?.status).toBe('VOID')
    expect(voided?.voidReason).toBe('ORDER_REFUNDED')

    const postRefundRefer = await prisma.customer.findUnique({ where: { id: referrer.id } })
    expect(postRefundRefer?.referralCount).toBe(0)
    expect(postRefundRefer?.referralTier).toBeNull()

    const revokedDiscount = await prisma.discount.findUnique({
      where: { id: voided!.rewardDiscountId! },
    })
    expect(revokedDiscount?.active).toBe(false)
    expect(revokedDiscount?.deactivatedReason).toBe('TIER_REVERSED_BY_REFUND')

    const revokedCC = await prisma.couponCode.findFirst({
      where: { discountId: voided!.rewardDiscountId! },
    })
    expect(revokedCC?.active).toBe(false)

    await prisma.order.delete({ where: { id: order.id } })
  })

  it('anti-fraud: rejects self-referral', async () => {
    await activateReferralProgram({
      venueId,
      newCustomerDiscountPercent: 10,
      tier1ReferralsRequired: 7,
      tier2ReferralsRequired: 12,
      tier3ReferralsRequired: 20,
      // NEW config API (Task 3): rewards are configured via `tiers`, not
      // the deprecated flat `tier{N}RewardPercent` fields — those are
      // type-compat only and are never written/read by the service anymore.
      tiers: [
        { tierLevel: 1, rewardType: 'PERCENT_COUPON', rewardPercent: 15 },
        { tierLevel: 2, rewardType: 'PERCENT_COUPON', rewardPercent: 20 },
        { tierLevel: 3, rewardType: 'PERCENT_COUPON', rewardPercent: 25 },
      ],
      rewardCouponExpiryDays: 90,
      codePrefix: 'TESTSMOKE',
    })

    const self = await prisma.customer.create({
      data: {
        venueId,
        firstName: 'Self',
        lastName: 'Test',
        phone: '5599999005',
        referralCode: 'TESTSMOKE-SELF005',
      },
    })

    const result = await validateReferralCode({
      venueId,
      referralCode: 'TESTSMOKE-SELF005',
      newCustomerId: self.id,
    })
    expect(result.valid).toBe(false)
    expect(result.reason).toBe('SELF_REFERRAL')
  })

  it('hz:95925cb6:D13 · Codex r6 #2: la ficha vieja de una clienta juntada decide como la que quedó (su propio código es autorreferido)', async () => {
    await activateReferralProgram({
      venueId,
      newCustomerDiscountPercent: 10,
      tier1ReferralsRequired: 7,
      tier2ReferralsRequired: 12,
      tier3ReferralsRequired: 20,
      tiers: [
        { tierLevel: 1, rewardType: 'PERCENT_COUPON', rewardPercent: 15 },
        { tierLevel: 2, rewardType: 'PERCENT_COUPON', rewardPercent: 20 },
        { tierLevel: 3, rewardType: 'PERCENT_COUPON', rewardPercent: 25 },
      ],
      rewardCouponExpiryDays: 90,
      codePrefix: 'TESTSMOKE',
    })
    const queda = await prisma.customer.create({
      data: { venueId, firstName: 'Queda', lastName: 'Junta', phone: '5599999013', referralCode: 'TESTSMOKE-JUNTA13' },
    })
    const vieja = await prisma.customer.create({ data: { venueId, firstName: 'Vieja', lastName: 'Junta', active: false } })
    await prisma.customer.update({ where: { id: vieja.id }, data: { juntadaConId: queda.id } })

    // El POS tenía abierta la ficha vieja y captura el código de la propia clienta.
    const result = await validateReferralCode({ venueId, referralCode: 'TESTSMOKE-JUNTA13', newCustomerId: vieja.id })
    expect(result.valid).toBe(false)
    expect(result.reason).toBe('SELF_REFERRAL')
  })

  it('hz:95925cb6:D13 · Codex r7 #2: capturar con la ficha vieja MIENTRAS corre la junta espera a la junta y decide con la que quedó', async () => {
    await activateReferralProgram({
      venueId,
      newCustomerDiscountPercent: 10,
      tier1ReferralsRequired: 7,
      tier2ReferralsRequired: 12,
      tier3ReferralsRequired: 20,
      tiers: [
        { tierLevel: 1, rewardType: 'PERCENT_COUPON', rewardPercent: 15 },
        { tierLevel: 2, rewardType: 'PERCENT_COUPON', rewardPercent: 20 },
        { tierLevel: 3, rewardType: 'PERCENT_COUPON', rewardPercent: 25 },
      ],
      rewardCouponExpiryDays: 90,
      codePrefix: 'TESTSMOKE',
    })
    const queda = await prisma.customer.create({
      data: { venueId, firstName: 'Queda', lastName: 'Cruce', phone: '5599999014', referralCode: 'TESTSMOKE-JUNTA14' },
    })
    const vieja = await prisma.customer.create({ data: { venueId, firstName: 'Vieja', lastName: 'Cruce' } })
    let tomada!: () => void
    let soltar!: () => void
    const candadoTomado = new Promise<void>(r => (tomada = r))
    const puedeTerminar = new Promise<void>(r => (soltar = r))
    // La junta: toma el candado de la vieja, la junta y todavía no confirma.
    const junta = prisma.$transaction(
      async tx => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${venueId}), hashtext(${vieja.id}))`
        await tx.$queryRaw`SELECT "id" FROM "Customer" WHERE "id" = ${vieja.id} FOR UPDATE`
        await tx.customer.update({ where: { id: vieja.id }, data: { active: false, juntadaConId: queda.id } })
        tomada()
        await puedeTerminar
      },
      { timeout: 20000 },
    )
    await candadoTomado
    // El POS captura el código de la propia clienta con la ficha vieja abierta.
    const captura = captureReferral({
      venueId,
      referralCode: 'TESTSMOKE-JUNTA14',
      newCustomerId: vieja.id,
      capturedByStaffVenueId: '',
    }).then(
      r => ({ ok: true as const, referredCustomerId: r.referredCustomerId }),
      (e: Error) => ({ ok: false as const, motivo: e.message }),
    )
    await new Promise(r => setTimeout(r, 400))
    soltar()
    await junta
    expect(await captura).toEqual({ ok: false, motivo: 'SELF_REFERRAL' })
    expect(await prisma.referral.count({ where: { venueId, referredCustomerId: { in: [vieja.id, queda.id] } } })).toBe(0)
  })

  it('hz:95925cb6:D13 · Codex r9 #1 y r10 #1: validar el código (el descuento del POS) con la ficha vieja MIENTRAS corre la junta espera a la junta y decide con la que quedó', async () => {
    await activateReferralProgram({
      venueId,
      newCustomerDiscountPercent: 10,
      tier1ReferralsRequired: 7,
      tier2ReferralsRequired: 12,
      tier3ReferralsRequired: 20,
      tiers: [
        { tierLevel: 1, rewardType: 'PERCENT_COUPON', rewardPercent: 15 },
        { tierLevel: 2, rewardType: 'PERCENT_COUPON', rewardPercent: 20 },
        { tierLevel: 3, rewardType: 'PERCENT_COUPON', rewardPercent: 25 },
      ],
      rewardCouponExpiryDays: 90,
      codePrefix: 'TESTSMOKE',
    })
    // La que quedó es la que tiene el código: con su propio código, la persona no es «clienta nueva» de nadie.
    const queda = await prisma.customer.create({
      data: { venueId, firstName: 'Queda', lastName: 'Valida', phone: '5599999015', referralCode: 'TESTSMOKE-JUNTA15' },
    })
    const vieja = await prisma.customer.create({ data: { venueId, firstName: 'Vieja', lastName: 'Valida' } })
    let tomada!: () => void
    let soltar!: () => void
    const candadoTomado = new Promise<void>(r => (tomada = r))
    const puedeTerminar = new Promise<void>(r => (soltar = r))
    const junta = prisma.$transaction(
      async tx => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${venueId}), hashtext(${vieja.id}))`
        await tx.$queryRaw`SELECT "id" FROM "Customer" WHERE "id" = ${vieja.id} FOR UPDATE`
        await tx.customer.update({ where: { id: vieja.id }, data: { active: false, juntadaConId: queda.id } })
        tomada()
        await puedeTerminar
      },
      { timeout: 20000 },
    )
    await candadoTomado
    // La CAJERA valida el código con la ficha vieja abierta: sin esperar a la junta, la vieja sale «clienta nueva».
    const validacion = validateReferralCode({ venueId, referralCode: 'TESTSMOKE-JUNTA15', newCustomerId: vieja.id })
    await new Promise(r => setTimeout(r, 400))
    soltar()
    await junta
    expect(await validacion).toMatchObject({ valid: false, reason: 'SELF_REFERRAL' })
  })

  it('hz:95925cb6:D13 · Codex r11: el referido que autoriza el gerente con la ficha vieja MIENTRAS corre la junta espera a la junta y no se refiere a sí misma', async () => {
    await activateReferralProgram({
      venueId,
      newCustomerDiscountPercent: 10,
      tier1ReferralsRequired: 7,
      tier2ReferralsRequired: 12,
      tier3ReferralsRequired: 20,
      tiers: [
        { tierLevel: 1, rewardType: 'PERCENT_COUPON', rewardPercent: 15 },
        { tierLevel: 2, rewardType: 'PERCENT_COUPON', rewardPercent: 20 },
        { tierLevel: 3, rewardType: 'PERCENT_COUPON', rewardPercent: 25 },
      ],
      rewardCouponExpiryDays: 90,
      codePrefix: 'TESTSMOKE',
    })
    const queda = await prisma.customer.create({
      data: { venueId, firstName: 'Queda', lastName: 'Gerente', phone: '5599999016', referralCode: 'TESTSMOKE-JUNTA16' },
    })
    const vieja = await prisma.customer.create({ data: { venueId, firstName: 'Vieja', lastName: 'Gerente' } })
    let tomada!: () => void
    let soltar!: () => void
    const candadoTomado = new Promise<void>(r => (tomada = r))
    const puedeTerminar = new Promise<void>(r => (soltar = r))
    const junta = prisma.$transaction(
      async tx => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${venueId}), hashtext(${vieja.id}))`
        await tx.$queryRaw`SELECT "id" FROM "Customer" WHERE "id" = ${vieja.id} FOR UPDATE`
        await tx.customer.update({ where: { id: vieja.id }, data: { active: false, juntadaConId: queda.id } })
        tomada()
        await puedeTerminar
      },
      { timeout: 20000 },
    )
    await candadoTomado
    // El GERENTE autoriza a la fuerza el código de la propia clienta con la ficha vieja abierta.
    const forzado = forceOverrideReferral({
      venueId,
      referralCode: 'TESTSMOKE-JUNTA16',
      existingCustomerId: vieja.id,
      capturedByStaffVenueId: '',
      managerStaffVenueId: '',
      reason: 'prueba del cruce',
    }).then(
      () => 'GUARDADO',
      (e: Error) => e.message,
    )
    await new Promise(r => setTimeout(r, 400))
    soltar()
    await junta
    expect(await forzado).toBe('SELF_REFERRAL')
    expect(await prisma.referral.count({ where: { venueId, referredCustomerId: { in: [vieja.id, queda.id] } } })).toBe(0)
  })

  it('anti-fraud: rejects code from another venue / unknown code', async () => {
    await activateReferralProgram({
      venueId,
      newCustomerDiscountPercent: 10,
      tier1ReferralsRequired: 7,
      tier2ReferralsRequired: 12,
      tier3ReferralsRequired: 20,
      // NEW config API (Task 3): rewards are configured via `tiers`, not
      // the deprecated flat `tier{N}RewardPercent` fields — those are
      // type-compat only and are never written/read by the service anymore.
      tiers: [
        { tierLevel: 1, rewardType: 'PERCENT_COUPON', rewardPercent: 15 },
        { tierLevel: 2, rewardType: 'PERCENT_COUPON', rewardPercent: 20 },
        { tierLevel: 3, rewardType: 'PERCENT_COUPON', rewardPercent: 25 },
      ],
      rewardCouponExpiryDays: 90,
      codePrefix: 'TESTSMOKE',
    })

    const newCustomer = await prisma.customer.create({
      data: { venueId, firstName: 'A', lastName: 'B', phone: '5599999006' },
    })

    const result = await validateReferralCode({
      venueId,
      referralCode: 'BOGUS-FAKEXX',
      newCustomerId: newCustomer.id,
    })
    expect(result.valid).toBe(false)
    expect(result.reason).toBe('CODE_NOT_FOUND')
  })

  it('manager force-override: bypasses EXISTING_CUSTOMER + writes ActivityLog with managerStaffVenueId', async () => {
    await activateReferralProgram({
      venueId,
      newCustomerDiscountPercent: 10,
      tier1ReferralsRequired: 7,
      tier2ReferralsRequired: 12,
      tier3ReferralsRequired: 20,
      // NEW config API (Task 3): rewards are configured via `tiers`, not
      // the deprecated flat `tier{N}RewardPercent` fields — those are
      // type-compat only and are never written/read by the service anymore.
      tiers: [
        { tierLevel: 1, rewardType: 'PERCENT_COUPON', rewardPercent: 15 },
        { tierLevel: 2, rewardType: 'PERCENT_COUPON', rewardPercent: 20 },
        { tierLevel: 3, rewardType: 'PERCENT_COUPON', rewardPercent: 25 },
      ],
      rewardCouponExpiryDays: 90,
      codePrefix: 'TESTSMOKE',
    })

    await prisma.customer.create({
      data: {
        venueId,
        firstName: 'Jose',
        lastName: 'Test',
        phone: '5599999007',
        referralCode: 'TESTSMOKE-JOSE007',
      },
    })
    const existingCustomer = await prisma.customer.create({
      data: { venueId, firstName: 'María', lastName: 'Existing', phone: '5599999008' },
    })

    const overridden = await forceOverrideReferral({
      venueId,
      referralCode: 'TESTSMOKE-JOSE007',
      existingCustomerId: existingCustomer.id,
      capturedByStaffVenueId: waiterStaffVenueId,
      managerStaffVenueId,
      reason: 'Cliente histórica, no se le había mencionado el programa antes',
    })
    expect(overridden.forcedOverride).toBe(true)

    const auditLog = await prisma.activityLog.findFirst({
      where: { venueId, action: 'REFERRAL_FORCE_OVERRIDE', entityId: overridden.id },
    })
    expect(auditLog).toBeTruthy()
    expect((auditLog?.data as any)?.managerStaffVenueId).toBe(managerStaffVenueId)
    expect((auditLog?.data as any)?.reason).toContain('Cliente histórica')
  })

  it('hz:0dc01bdd:D17: el referido que viene en la venta se registra antes del pago, cuenta al pagarse y un reintento no lo duplica', async () => {
    // Un negocio demo está exento del plan; el mesero trae `referral:read` de fábrica.
    await prisma.venue.update({ where: { id: venueId }, data: { status: 'LIVE_DEMO' } })
    await activateReferralProgram({
      venueId,
      newCustomerDiscountPercent: 10,
      tier1ReferralsRequired: 1,
      tier2ReferralsRequired: 2,
      tier3ReferralsRequired: 3,
      tiers: [
        { tierLevel: 1, rewardType: 'PERCENT_COUPON', rewardPercent: 15 },
        { tierLevel: 2, rewardType: 'PERCENT_COUPON', rewardPercent: 20 },
        { tierLevel: 3, rewardType: 'PERCENT_COUPON', rewardPercent: 25 },
      ],
      rewardCouponExpiryDays: 90,
      codePrefix: 'TESTSMOKE',
    })
    const referrer = await prisma.customer.create({
      data: { venueId, firstName: 'Ana', lastName: 'Test', phone: '5599999171', referralCode: 'TESTSMOKE-ANA171' },
    })
    const clienta = await prisma.customer.create({ data: { venueId, firstName: 'Eva', lastName: 'Test', phone: '5599999172' } })
    const vender = (n: number) =>
      prisma.order.create({
        data: {
          venueId,
          customerId: clienta.id,
          orderNumber: `TEST-REF-D17-${n}-${Date.now()}`,
          status: 'PENDING',
          subtotal: 100,
          taxAmount: 0,
          total: 90,
          paidAmount: 0,
          remainingBalance: 90,
          discountAmount: 10,
          tipAmount: 0,
        },
      })
    const peticion = {
      params: { venueId },
      headers: {},
      body: { staffId: fixtureStaffIds[0], customerId: clienta.id, referralCode: 'TESTSMOKE-ANA171' },
      authContext: { userId: fixtureStaffIds[0], venueId, orgId: organizationId, role: 'WAITER' },
    } as any

    const venta = await vender(1)
    await registrarReferidoDeLaVenta(peticion, venta.id)
    await registrarReferidoDeLaVenta(peticion, venta.id) // la respuesta se perdió y la terminal repite la misma venta
    const [registrado, ...otros] = await prisma.referral.findMany({ where: { venueId } })
    expect(otros).toHaveLength(0)
    expect(registrado).toMatchObject({
      status: 'PENDING',
      qualifyingOrderId: venta.id,
      referrerCustomerId: referrer.id,
      referredCustomerId: clienta.id,
      capturedByStaffVenueId: waiterStaffVenueId,
    })

    await prisma.order.update({
      where: { id: venta.id },
      data: { status: 'COMPLETED', paymentStatus: 'PAID', paidAmount: 90, remainingBalance: 0 },
    })
    await onOrderPaid({ orderId: venta.id, venueId })
    expect((await prisma.referral.findUniqueOrThrow({ where: { id: registrado.id } })).status).toBe('QUALIFIED')
    expect((await prisma.customer.findUniqueOrThrow({ where: { id: referrer.id } })).referralCount).toBe(1)

    // Ya compró: en la siguiente venta el código no procede. No lanza (la venta no se frena) y no registra otro.
    await registrarReferidoDeLaVenta(peticion, (await vender(2)).id)
    expect(await prisma.referral.count({ where: { venueId } })).toBe(1)
  })

  /** Una clienta nueva con el código de Ana en dos cuentas sin pagar; con dos referidos contados saldría un premio. */
  const dosCuentasSinPagar = async (codigo: string) => {
    await prisma.venue.update({ where: { id: venueId }, data: { status: 'LIVE_DEMO' } })
    await activateReferralProgram({
      venueId,
      newCustomerDiscountPercent: 10,
      tier1ReferralsRequired: 2,
      tier2ReferralsRequired: 3,
      tier3ReferralsRequired: 4,
      tiers: [
        { tierLevel: 1, rewardType: 'PERCENT_COUPON', rewardPercent: 15 },
        { tierLevel: 2, rewardType: 'PERCENT_COUPON', rewardPercent: 20 },
        { tierLevel: 3, rewardType: 'PERCENT_COUPON', rewardPercent: 25 },
      ],
      rewardCouponExpiryDays: 90,
      codePrefix: 'TESTSMOKE',
    })
    const referrer = await prisma.customer.create({ data: { venueId, firstName: 'Ana', lastName: 'Test', referralCode: codigo } })
    const clienta = await prisma.customer.create({ data: { venueId, firstName: 'Eva', lastName: 'Test' } })
    const cuentas = await Promise.all(
      [1, 2].map(n =>
        prisma.order.create({
          data: {
            venueId,
            customerId: clienta.id,
            orderNumber: `TEST-REF-D17-DOS-${n}-${Date.now()}`,
            status: 'PENDING',
            subtotal: 100,
            taxAmount: 0,
            total: 90,
            paidAmount: 0,
            remainingBalance: 90,
            discountAmount: 10,
            tipAmount: 0,
          },
        }),
      ),
    )
    const registrar = (orderId: string, referralCode = codigo, customerId: string | null = clienta.id) =>
      registrarReferidoDeLaVenta(
        {
          params: { venueId },
          headers: {},
          body: { staffId: fixtureStaffIds[0], customerId, referralCode },
          authContext: { userId: fixtureStaffIds[0], venueId, orgId: organizationId, role: 'WAITER' },
        } as any,
        orderId,
      )
    const pagar = async (id: string) => {
      await prisma.order.update({
        where: { id },
        data: { status: 'COMPLETED', paymentStatus: 'PAID', paidAmount: 90, remainingBalance: 0 },
      })
      await onOrderPaid({ orderId: id, venueId })
    }
    const cuentaUnaSolaVez = async () => {
      const filas = await prisma.referral.findMany({ where: { venueId } })
      expect(filas.map(f => f.status).sort()).toEqual(['QUALIFIED', 'VOID'])
      expect((await prisma.customer.findUniqueOrThrow({ where: { id: referrer.id } })).referralCount).toBe(1)
      expect(await prisma.referralTierUnlock.count({ where: { customerId: referrer.id } })).toBe(0)
    }
    return { referrer, clienta, cuentas, registrar, pagar, cuentaUnaSolaVez }
  }

  it.each([
    ['una después de la otra', false],
    ['al mismo tiempo', true],
  ])('hz:0dc01bdd:D17: dos cuentas sin pagar de la misma clienta nueva, pagadas %s, cuentan una sola vez', async (_como, aLaVez) => {
    const { cuentas, registrar, pagar, cuentaUnaSolaVez } = await dosCuentasSinPagar(`TESTSMOKE-DOS${aLaVez ? 1 : 0}`)
    for (const cuenta of cuentas) await registrar(cuenta.id)
    expect(await prisma.referral.count({ where: { venueId, status: 'PENDING' } })).toBe(2)

    if (aLaVez) await Promise.all(cuentas.map(c => pagar(c.id)))
    else for (const c of cuentas) await pagar(c.id)

    await cuentaUnaSolaVez()
  })

  it('hz:0dc01bdd:D17 · Codex r1 #5: una caja cobra la primera cuenta MIENTRAS otra registra el código en la segunda, y cuenta una sola vez', async () => {
    const { referrer, clienta, cuentas, registrar, pagar, cuentaUnaSolaVez } = await dosCuentasSinPagar('TESTSMOKE-CRUCE')
    await registrar(cuentas[0].id)
    let tomada!: () => void
    let soltar!: () => void
    const candadoTomado = new Promise<void>(r => (tomada = r))
    const puedeTerminar = new Promise<void>(r => (soltar = r))
    // La captura de la segunda, ya validada (nadie ha pagado) y todavía sin confirmar.
    const captura = prisma.$transaction(
      async tx => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${venueId}), hashtext(${clienta.id}))`
        await tx.referral.create({
          data: {
            venueId,
            referrerCustomerId: referrer.id,
            referredCustomerId: clienta.id,
            status: 'PENDING',
            qualifyingOrderId: cuentas[1].id,
          },
        })
        tomada()
        await puedeTerminar
      },
      { timeout: 20000 },
    )
    await candadoTomado
    const primera = pagar(cuentas[0].id)
    await new Promise(r => setTimeout(r, 400))
    soltar()
    await captura
    await primera
    await pagar(cuentas[1].id)

    await cuentaUnaSolaVez()
  })

  it('hz:0dc01bdd:D17 · Codex r1 #3: una venta que nace pagada ($0 con un referido del 100 %) también cuenta', async () => {
    const { referrer, cuentas, registrar } = await dosCuentasSinPagar('TESTSMOKE-CERO')
    await prisma.order.update({
      where: { id: cuentas[0].id },
      data: { status: 'COMPLETED', paymentStatus: 'PAID', total: 0, discountAmount: 100, remainingBalance: 0 },
    })

    await registrar(cuentas[0].id)

    expect((await prisma.referral.findFirstOrThrow({ where: { venueId } })).status).toBe('QUALIFIED')
    expect((await prisma.customer.findUniqueOrThrow({ where: { id: referrer.id } })).referralCount).toBe(1)
  })

  it('hz:0dc01bdd:D17 · Codex r2 #1: la misma venta llega con otro código (se perdió la respuesta y la cajera lo cambió): cuenta el último', async () => {
    const { referrer: ana, cuentas, registrar, pagar } = await dosCuentasSinPagar('TESTSMOKE-ANA')
    const bea = await prisma.customer.create({ data: { venueId, firstName: 'Bea', lastName: 'Test', referralCode: 'TESTSMOKE-BEA' } })
    const [venta] = cuentas

    await registrar(venta.id)
    await registrar(venta.id, 'TESTSMOKE-BEA')
    await registrar(venta.id, 'TESTSMOKE-BEA') // y otra vez la misma
    await pagar(venta.id)

    const filas = await prisma.referral.findMany({ where: { venueId }, orderBy: { createdAt: 'asc' } })
    expect(filas.map(f => [f.referrerCustomerId, f.status, f.voidReason])).toEqual([
      [ana.id, 'VOID', 'REFERRER_CHANGED'],
      [bea.id, 'QUALIFIED', null],
    ])
    expect((await prisma.customer.findUniqueOrThrow({ where: { id: ana.id } })).referralCount).toBe(0)
    expect((await prisma.customer.findUniqueOrThrow({ where: { id: bea.id } })).referralCount).toBe(1)

    // Ya pagada, otro código no le quita su premio a quien ya contó.
    await registrar(venta.id, 'TESTSMOKE-ANA')
    expect(await prisma.referral.count({ where: { venueId, status: 'QUALIFIED', referrerCustomerId: bea.id } })).toBe(1)
    expect(await prisma.referral.count({ where: { venueId } })).toBe(2)
  })

  it('hz:f0195707:D2 · Codex r1 #3: la misma venta llega otra vez con el código quitado: no cuenta; si ya contó, no se toca', async () => {
    const { referrer: ana, cuentas, registrar, pagar } = await dosCuentasSinPagar('TESTSMOKE-QUITAR')
    const [quitada, pagada] = cuentas

    await registrar(quitada.id)
    await registrar(pagada.id)
    await registrar(quitada.id, '')
    expect(await prisma.referral.findMany({ where: { venueId, qualifyingOrderId: quitada.id } })).toMatchObject([
      { status: 'VOID', voidReason: 'REFERRER_REMOVED' },
    ])
    expect(await prisma.referral.count({ where: { venueId, qualifyingOrderId: pagada.id, status: 'PENDING' } })).toBe(1)

    await pagar(pagada.id)
    await registrar(pagada.id, '')
    expect(await prisma.referral.count({ where: { venueId, qualifyingOrderId: pagada.id, status: 'QUALIFIED' } })).toBe(1)
    await pagar(quitada.id)
    expect((await prisma.customer.findUniqueOrThrow({ where: { id: ana.id } })).referralCount).toBe(1)
  })

  it('hz:f0195707:D2 · Codex r2 #3: la caja cambió de clienta, o la venta ya se pagó: el referido de esa venta no se toca', async () => {
    const { referrer: ana, cuentas, registrar } = await dosCuentasSinPagar('TESTSMOKE-OTRACLIENTA')
    const otra = await prisma.customer.create({ data: { venueId, firstName: 'Otra', lastName: 'Test' } })
    await prisma.customer.create({ data: { venueId, firstName: 'Bea', lastName: 'Test', referralCode: 'TESTSMOKE-BEA2' } })
    const [deEva, pagada] = cuentas
    const intacto = (id: string) =>
      prisma.referral.count({ where: { venueId, qualifyingOrderId: id, status: 'PENDING', referrerCustomerId: ana.id } })

    await registrar(deEva.id)
    await registrar(deEva.id, '', otra.id)
    await registrar(deEva.id, '', null)
    await registrar(deEva.id, 'TESTSMOKE-BEA2', otra.id)
    expect(await intacto(deEva.id)).toBe(1)

    // Otra caja la cobró y su referido está por contar: el reintento sin código llega en ese instante.
    await registrar(pagada.id)
    await prisma.order.update({ where: { id: pagada.id }, data: { status: 'COMPLETED', paymentStatus: 'PAID', remainingBalance: 0 } })
    await registrar(pagada.id, '')
    expect(await intacto(pagada.id)).toBe(1)
    // Codex r3 #3: y con otro código tampoco cambia de dueña; ese mismo reintento termina de contarlo.
    await registrar(pagada.id, 'TESTSMOKE-BEA2')
    expect(await prisma.referral.findMany({ where: { venueId, qualifyingOrderId: pagada.id } })).toMatchObject([
      { status: 'QUALIFIED', referrerCustomerId: ana.id },
    ])
  })

  it('hz:f0195707:D2 · Codex r3 #6: el reintento de una venta ya cancelada no revive su referido', async () => {
    const { cuentas, registrar } = await dosCuentasSinPagar('TESTSMOKE-CANCELADA')
    await prisma.order.update({ where: { id: cuentas[0].id }, data: { status: 'CANCELLED' } })
    await registrar(cuentas[0].id)
    expect(await prisma.referral.count({ where: { venueId, qualifyingOrderId: cuentas[0].id } })).toBe(0)
  })

  it('hz:0dc01bdd:D17 · Codex r2 #2: quien ya contó como clienta nueva no vuelve a contar aunque la quiten de aquella venta', async () => {
    const { referrer, clienta, cuentas, registrar, pagar } = await dosCuentasSinPagar('TESTSMOKE-QUITADA')
    await registrar(cuentas[0].id)
    await prisma.order.update({ where: { id: cuentas[0].id }, data: { customerId: null } })
    await pagar(cuentas[0].id)

    expect(await validateReferralCode({ venueId, referralCode: 'TESTSMOKE-QUITADA', newCustomerId: clienta.id })).toMatchObject({
      valid: false,
      reason: 'EXISTING_CUSTOMER',
    })
    await registrar(cuentas[1].id)
    await pagar(cuentas[1].id)
    expect((await prisma.customer.findUniqueOrThrow({ where: { id: referrer.id } })).referralCount).toBe(1)
  })

  it('hz:0dc01bdd:D17 · Codex r2 #5: el referido se guardó pero no se alcanzó a calificar; al repetir la misma venta, cuenta', async () => {
    const { referrer, clienta, cuentas, registrar } = await dosCuentasSinPagar('TESTSMOKE-REPITE')
    await prisma.referral.create({
      data: {
        venueId,
        referrerCustomerId: referrer.id,
        referredCustomerId: clienta.id,
        status: 'PENDING',
        qualifyingOrderId: cuentas[0].id,
      },
    })
    await prisma.order.update({ where: { id: cuentas[0].id }, data: { status: 'COMPLETED', paymentStatus: 'PAID', remainingBalance: 0 } })

    await registrar(cuentas[0].id)

    expect((await prisma.customer.findUniqueOrThrow({ where: { id: referrer.id } })).referralCount).toBe(1)
  })

  it('hz:0dc01bdd:D17 · Codex r2 #3: la venta sin red la sube otra persona sin el permiso: vale el de quien la vendió', async () => {
    const { clienta, cuentas } = await dosCuentasSinPagar('TESTSMOKE-SUBE')
    const peticion = (vendio: string) =>
      ({
        params: { venueId },
        headers: {},
        body: { staffId: vendio, customerId: clienta.id, referralCode: 'TESTSMOKE-SUBE' },
        authContext: { userId: 'sin-puesto-aqui', venueId, orgId: organizationId, role: 'CASHIER' },
      }) as any

    await registrarReferidoDeLaVenta(peticion('nadie'), cuentas[0].id)
    expect(await prisma.referral.count({ where: { venueId } })).toBe(0)
    await registrarReferidoDeLaVenta(peticion(fixtureStaffIds[0]), cuentas[0].id)
    expect(await prisma.referral.count({ where: { venueId, status: 'PENDING' } })).toBe(1)
  })

  it('manual void: rejects on QUALIFIED Referral (use refund instead)', async () => {
    await activateReferralProgram({
      venueId,
      newCustomerDiscountPercent: 10,
      tier1ReferralsRequired: 1,
      tier2ReferralsRequired: 2,
      tier3ReferralsRequired: 3,
      // NEW config API (Task 3): rewards are configured via `tiers`, not
      // the deprecated flat `tier{N}RewardPercent` fields — those are
      // type-compat only and are never written/read by the service anymore.
      tiers: [
        { tierLevel: 1, rewardType: 'PERCENT_COUPON', rewardPercent: 15 },
        { tierLevel: 2, rewardType: 'PERCENT_COUPON', rewardPercent: 20 },
        { tierLevel: 3, rewardType: 'PERCENT_COUPON', rewardPercent: 25 },
      ],
      rewardCouponExpiryDays: 90,
      codePrefix: 'TESTSMOKE',
    })

    await prisma.customer.create({
      data: {
        venueId,
        firstName: 'Jose',
        lastName: 'Test',
        phone: '5599999009',
        referralCode: 'TESTSMOKE-JOSE009',
      },
    })
    const newCustomer = await prisma.customer.create({
      data: { venueId, firstName: 'María', lastName: 'Test', phone: '5599999010' },
    })

    const ref = await captureReferral({
      venueId,
      referralCode: 'TESTSMOKE-JOSE009',
      newCustomerId: newCustomer.id,
      capturedByStaffVenueId: waiterStaffVenueId,
    })
    const order = await prisma.order.create({
      data: {
        venueId,
        customerId: newCustomer.id,
        orderNumber: `TEST-REF-VOID-${Date.now()}`,
        status: 'PENDING',
        subtotal: 500,
        taxAmount: 80,
        total: 580,
        paidAmount: 0,
        remainingBalance: 580,
        discountAmount: 0,
        tipAmount: 0,
      },
    })
    await prisma.referral.update({
      where: { id: ref.id },
      data: { qualifyingOrderId: order.id },
    })
    await prisma.order.update({
      where: { id: order.id },
      // Simula el cobro que CIERRA la cuenta, no sólo el cierre operativo:
      // `onOrderPaid` relee la orden y aborta si no quedó PAGADA (guardia de
      // estado). Marcar sólo `status: 'COMPLETED'` dejaba la orden en
      // paidAmount 0 / remainingBalance 580 — un estado que ningún camino de
      // cobro real produce, y con el que el referido NO debe calificar.
      data: { status: 'COMPLETED', paymentStatus: 'PAID', paidAmount: 580, remainingBalance: 0 },
    })
    await onOrderPaid({ orderId: order.id, venueId })

    await expect(
      manualVoidReferral({
        referralId: ref.id,
        reason: 'fraud test',
        staffVenueId: managerStaffVenueId,
      }),
    ).rejects.toThrow(/already qualified/i)

    await prisma.order.delete({ where: { id: order.id } })
  })
})
