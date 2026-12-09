/**
 * Proves the Pro→Free seat reconciliation hook fires on the paid→Free transition in the Stripe
 * webhook, and ONLY there:
 *   - handleSubscriptionUpdated('canceled') for a BASE-PLAN feature → executeSeatReconciliation(venue)
 *   - handleSubscriptionUpdated('canceled') for a NON-base-plan add-on → NOT called
 *   - handleSubscriptionDeleted for a base-plan sub → executeSeatReconciliation(venue)
 *   - a reconciliation failure PROPAGATES: the event stays FAILED and the stripe-webhook-reconciliation cron replays
 *     it (the handler is idempotent). Swallowing it left the venue over the cap with nobody retrying (Codex, 28-sep).
 *
 * Self-contained prisma + dependency mocks (does not touch the existing webhook test's mocks).
 */
import Stripe from 'stripe'

// Mock the reconciliation service so we can assert the hooks are invoked (the service's own
// behavior is covered by seatReconciliation.service.test.ts).
jest.mock('@/services/dashboard/seatReconciliation.service', () => ({
  __esModule: true,
  executeSeatReconciliation: jest.fn().mockResolvedValue(0),
  restaurarLugares: jest.fn().mockResolvedValue(0),
  REINTENTOS_DE_RESTAURAR: { retries: 2, initialDelay: 1 },
}))

// Mock the Stripe service module to avoid SDK init at import time.
jest.mock('@/services/stripe.service', () => ({
  // 6ª auditoría: los handlers consultan el estado VIGENTE antes de activar.
  estadoDeLaSuscripcion: jest.fn().mockResolvedValue('active'),
  // 8ª auditoría: el handler lee la suscripción VIGENTE (status + trial_end). Este mock DELEGA en
  // `estadoDeLaSuscripcion`, así que un test que fije el estado controla los dos sin tocar nada más.
  // V5-A paso 6: la fila de plan sigue su camino sólo si la suscripción vende ese plan (por defecto, sí).
  suscripcionVendeElPlan: jest.fn().mockResolvedValue(true),
  entregarSuscripcionDePlan: jest.fn().mockResolvedValue(null),
  suscripcionVigente: jest.fn(async function (this: unknown, id: string) {
    const m = jest.requireMock('@/services/stripe.service') as { estadoDeLaSuscripcion: jest.Mock }
    return { status: await m.estadoDeLaSuscripcion(id), trialEnd: null }
  }),
  __esModule: true,
  default: jest.fn(),
  handlePaymentFailure: jest.fn(),
  generateBillingPortalUrl: jest.fn(),
  fulfillPlanCheckout: jest.fn(),
}))
jest.mock('@/services/dashboard/creditPack.public.service', () => ({
  __esModule: true,
  fulfillPurchase: jest.fn(),
}))
jest.mock('@/services/email.service', () => ({ __esModule: true, default: { sendTrialEndingEmail: jest.fn() } }))
jest.mock('@/services/access/planNotification.service', () => ({
  __esModule: true,
  resolvePlanNotificationTarget: jest.fn(),
}))
jest.mock('@/services/dashboard/notification.dashboard.service', () => ({ createNotification: jest.fn() }))
jest.mock('@/services/dashboard/token-budget.service', () => ({ tokenBudgetService: {} }))
jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getServer: () => null, broadcastToVenue: jest.fn() } }))

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    venueFeature: { findFirst: jest.fn(), findMany: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
    venue: { findUnique: jest.fn(), update: jest.fn() },
    webhookEvent: { create: jest.fn(), update: jest.fn(), findUnique: jest.fn() },
    hybridBillingOperation: { findFirst: jest.fn().mockResolvedValue(null) },
  },
}))

jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))

import prisma from '@/utils/prismaClient'
import { fulfillPlanCheckout } from '@/services/stripe.service'
import { executeSeatReconciliation, restaurarLugares } from '@/services/dashboard/seatReconciliation.service'
import { handleSubscriptionUpdated, handleSubscriptionDeleted, handleStripeWebhookEvent } from '@/services/stripe.webhook.service'

const execMock = executeSeatReconciliation as jest.Mock
const reactivateMock = restaurarLugares as jest.Mock
const fulfillMock = fulfillPlanCheckout as jest.Mock

function baseplanFeature(overrides: Record<string, unknown> = {}) {
  return {
    id: 'vf_1',
    venueId: 'venue_1',
    featureId: 'feat_1',
    active: true,
    feature: { code: 'PLAN_PRO', name: 'Plan Avoqado Pro' },
    venue: { id: 'venue_1', name: 'Test Venue', status: 'ACTIVE' },
    ...overrides,
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  // 🔴 `jest.clearAllMocks()` NO resetea implementaciones: sin esto, un `mockResolvedValue`
  // puesto dentro de un test se filtra a los siguientes de la suite. El default es «al corriente».
  ;(require('@/services/stripe.service').estadoDeLaSuscripcion as jest.Mock).mockResolvedValue('active')
  ;(prisma.venueFeature.update as jest.Mock).mockResolvedValue({})
  ;(prisma.venueFeature.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
})

describe('stripe webhook → seat reconciliation hook', () => {
  it('runs executeSeatReconciliation on a base-plan paid→Free transition (status=canceled)', async () => {
    ;(prisma.venueFeature.findFirst as jest.Mock).mockResolvedValue(baseplanFeature())
    ;(require('@/services/stripe.service').estadoDeLaSuscripcion as jest.Mock).mockResolvedValue('canceled')

    await handleSubscriptionUpdated({ id: 'sub_1', status: 'canceled' } as Stripe.Subscription)

    expect(prisma.venueFeature.updateMany).toHaveBeenCalled() // feature deactivated first
    expect(execMock).toHaveBeenCalledWith('venue_1') // then reconciliation runs
  })

  it('does NOT run reconciliation when the canceled feature is a non-base-plan add-on', async () => {
    ;(prisma.venueFeature.findFirst as jest.Mock).mockResolvedValue(
      baseplanFeature({ feature: { code: 'CHATBOT', name: 'Chatbot Add-on' } }),
    )
    ;(require('@/services/stripe.service').estadoDeLaSuscripcion as jest.Mock).mockResolvedValue('canceled')

    await handleSubscriptionUpdated({ id: 'sub_2', status: 'canceled' } as Stripe.Subscription)

    expect(prisma.venueFeature.updateMany).toHaveBeenCalled()
    expect(execMock).not.toHaveBeenCalled() // add-ons don't trigger seat reconciliation
  })

  it('runs reconciliation from handleSubscriptionDeleted for a base-plan subscription', async () => {
    ;(prisma.venueFeature.findMany as jest.Mock).mockResolvedValue([{ venueId: 'venue_1', feature: { code: 'PLAN_PRO' } }])

    await handleSubscriptionDeleted({ id: 'sub_3' } as Stripe.Subscription)

    expect(prisma.venueFeature.updateMany).toHaveBeenCalled() // features deactivated
    expect(execMock).toHaveBeenCalledWith('venue_1')
  })

  it('🔴 a reconciliation failure propagates, so the event stays FAILED and the cron replays it', async () => {
    ;(prisma.venueFeature.findFirst as jest.Mock).mockResolvedValue(baseplanFeature())
    execMock.mockRejectedValueOnce(new Error('boom'))
    ;(require('@/services/stripe.service').estadoDeLaSuscripcion as jest.Mock).mockResolvedValue('canceled')

    await expect(handleSubscriptionUpdated({ id: 'sub_4', status: 'canceled' } as Stripe.Subscription)).rejects.toThrow('boom')
    expect(execMock).toHaveBeenCalledWith('venue_1')
  })
})

describe('the origin of a hybrid replacement: its delivery settles the team, not this webhook', () => {
  const logger = jest.requireMock('@/config/logger').default as { warn: jest.Mock }
  const replacementQuery = {
    // Tenant-scoped: another venue's purchase replacing a subscription with the same id must never defer this one.
    where: { step: 'REPLACE:sub_origin', purchase: { venueId: 'venue_1' } },
    orderBy: { createdAt: 'desc' },
    select: { purchaseId: true, purchase: { select: { status: true } } },
  }

  it('defers while the hybrid purchase replacing the deleted subscription is still in flight', async () => {
    ;(prisma.venueFeature.findMany as jest.Mock).mockResolvedValueOnce([{ venueId: 'venue_1', feature: { code: 'PLAN_PRO' } }])
    ;((prisma as any).hybridBillingOperation.findFirst as jest.Mock).mockResolvedValueOnce({
      purchaseId: 'purchase_1',
      purchase: { status: 'PAYMENT_PENDING' },
    })
    await handleSubscriptionDeleted({ id: 'sub_origin' } as Stripe.Subscription)
    expect((prisma as any).hybridBillingOperation.findFirst).toHaveBeenCalledWith(replacementQuery)
    expect(execMock).not.toHaveBeenCalled()
    expect(logger.warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ venueId: 'venue_1', subscriptionId: 'sub_origin', purchaseStatus: 'PAYMENT_PENDING' }),
    )
  })

  it('also defers from the canceled status update of that same subscription', async () => {
    ;(prisma.venueFeature.findFirst as jest.Mock).mockResolvedValue(baseplanFeature())
    ;(require('@/services/stripe.service').estadoDeLaSuscripcion as jest.Mock).mockResolvedValue('canceled')
    ;((prisma as any).hybridBillingOperation.findFirst as jest.Mock).mockResolvedValueOnce({
      purchaseId: 'purchase_1',
      purchase: { status: 'COMPLETED' },
    })
    await handleSubscriptionUpdated({ id: 'sub_origin', status: 'canceled' } as Stripe.Subscription)
    expect((prisma as any).hybridBillingOperation.findFirst).toHaveBeenCalledWith(replacementQuery)
    expect(execMock).not.toHaveBeenCalled()
  })

  it('also defers while that purchase awaits review: the sweep keeps retrying it, so it can still deliver', async () => {
    ;(prisma.venueFeature.findMany as jest.Mock).mockResolvedValueOnce([{ venueId: 'venue_1', feature: { code: 'PLAN_PRO' } }])
    ;((prisma as any).hybridBillingOperation.findFirst as jest.Mock).mockResolvedValueOnce({
      purchaseId: 'purchase_1',
      purchase: { status: 'REQUIRES_REVIEW' },
    })
    await handleSubscriptionDeleted({ id: 'sub_origin' } as Stripe.Subscription)
    expect(execMock).not.toHaveBeenCalled()
    expect(logger.warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ venueId: 'venue_1', subscriptionId: 'sub_origin', purchaseStatus: 'REQUIRES_REVIEW' }),
    )
  })

  it('enforces the cap now when that purchase will never deliver', async () => {
    for (const status of ['CANCELLED', 'EXPIRED']) {
      execMock.mockClear()
      logger.warn.mockClear()
      ;(prisma.venueFeature.findMany as jest.Mock).mockResolvedValueOnce([{ venueId: 'venue_1', feature: { code: 'PLAN_PRO' } }])
      ;((prisma as any).hybridBillingOperation.findFirst as jest.Mock).mockResolvedValueOnce({
        purchaseId: 'purchase_1',
        purchase: { status },
      })
      await handleSubscriptionDeleted({ id: 'sub_origin' } as Stripe.Subscription)
      expect(execMock).toHaveBeenCalledWith('venue_1')
      expect(logger.warn).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ venueId: 'venue_1', subscriptionId: 'sub_origin', purchaseStatus: status }),
      )
    }
  })

  it('still enforces the cap for a subscription no replacement owns', async () => {
    ;(prisma.venueFeature.findMany as jest.Mock).mockResolvedValueOnce([{ venueId: 'venue_1', feature: { code: 'PLAN_PRO' } }])
    await handleSubscriptionDeleted({ id: 'sub_plain' } as Stripe.Subscription)
    expect((prisma as any).hybridBillingOperation.findFirst).toHaveBeenCalledWith({
      ...replacementQuery,
      where: { step: 'REPLACE:sub_plain', purchase: { venueId: 'venue_1' } },
    })
    expect(execMock).toHaveBeenCalledWith('venue_1')
    expect(logger.warn).not.toHaveBeenCalled()
  })
})

describe('stripe webhook → seat REACTIVATION hook (re-upgrade to paid plan)', () => {
  const logger = jest.requireMock('@/config/logger').default as { error: jest.Mock; warn: jest.Mock; info: jest.Mock }
  it('runs restaurarLugares (re-reads the cap) on a base-plan Free→paid transition (status=active)', async () => {
    ;(prisma.venueFeature.findFirst as jest.Mock).mockResolvedValue(baseplanFeature())
    ;(require('@/services/stripe.service').estadoDeLaSuscripcion as jest.Mock).mockResolvedValue('active')

    await handleSubscriptionUpdated({ id: 'sub_5', status: 'active' } as Stripe.Subscription)

    expect(prisma.venueFeature.updateMany).toHaveBeenCalled() // feature (re)activated
    expect(reactivateMock).toHaveBeenCalledWith('venue_1') // cap-deactivated seats reactivated
    expect(execMock).not.toHaveBeenCalled() // never deactivates on an activation
  })

  it('does NOT reactivate when the activated feature is a non-base-plan add-on', async () => {
    ;(prisma.venueFeature.findFirst as jest.Mock).mockResolvedValue(
      baseplanFeature({ feature: { code: 'CHATBOT', name: 'Chatbot Add-on' } }),
    )
    ;(require('@/services/stripe.service').estadoDeLaSuscripcion as jest.Mock).mockResolvedValue('active')

    await handleSubscriptionUpdated({ id: 'sub_6', status: 'active' } as Stripe.Subscription)

    expect(prisma.venueFeature.updateMany).toHaveBeenCalled()
    expect(reactivateMock).not.toHaveBeenCalled() // add-ons don't trigger seat reactivation
  })

  it('a reactivation failure never throws (webhook must not fail)', async () => {
    ;(prisma.venueFeature.findFirst as jest.Mock).mockResolvedValue(baseplanFeature())
    reactivateMock.mockRejectedValueOnce(new Error('boom'))
    ;(require('@/services/stripe.service').estadoDeLaSuscripcion as jest.Mock).mockResolvedValue('active')

    await expect(handleSubscriptionUpdated({ id: 'sub_7', status: 'active' } as Stripe.Subscription)).resolves.toBe(true)
    expect(reactivateMock).toHaveBeenCalledWith('venue_1')
  })

  // C13 (Codex b1b r1 #13): the restore now waits for locks; one busy wait must not leave the team suspended after paying Pro.
  it('🔴 two failed restores (lock wait) then success: retried, the seats come back, the webhook still answers true', async () => {
    ;(prisma.venueFeature.findFirst as jest.Mock).mockResolvedValue(baseplanFeature())
    const espera = Object.assign(new Error('Transaction already closed'), { code: 'P2028' })
    reactivateMock.mockRejectedValueOnce(espera).mockRejectedValueOnce(espera).mockResolvedValueOnce(2)
    ;(require('@/services/stripe.service').estadoDeLaSuscripcion as jest.Mock).mockResolvedValue('active')

    await expect(handleSubscriptionUpdated({ id: 'sub_7b', status: 'active' } as Stripe.Subscription)).resolves.toBe(true)
    expect(reactivateMock).toHaveBeenCalledTimes(3)
    expect(logger.error).not.toHaveBeenCalledWith(expect.stringContaining('failed to reactivate'), expect.anything())
  })

  it('three failed restores: gives up with a 🚨 and the webhook still answers true (what it marks SUCCESS does not change)', async () => {
    ;(prisma.venueFeature.findFirst as jest.Mock).mockResolvedValue(baseplanFeature())
    reactivateMock.mockRejectedValueOnce(new Error('a')).mockRejectedValueOnce(new Error('b')).mockRejectedValueOnce(new Error('c'))
    ;(require('@/services/stripe.service').estadoDeLaSuscripcion as jest.Mock).mockResolvedValue('active')

    await expect(handleSubscriptionUpdated({ id: 'sub_7c', status: 'active' } as Stripe.Subscription)).resolves.toBe(true)
    expect(reactivateMock).toHaveBeenCalledTimes(3)
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('🚨'), expect.objectContaining({ venueId: 'venue_1' }))
  })

  it('runs restaurarLugares on fulfillPlanCheckout (base-plan checkout.session.completed)', async () => {
    ;(prisma.webhookEvent.create as jest.Mock).mockResolvedValue({ id: 'whe_1' })
    ;(prisma.webhookEvent.update as jest.Mock).mockResolvedValue({})
    ;(prisma.venue.findUnique as jest.Mock).mockResolvedValue({ id: 'venue_1' })
    fulfillMock.mockResolvedValue({
      venueId: 'venue_1',
      featureId: 'feat_1',
      featureCode: 'PLAN_PRO',
      subscriptionId: 'sub_8',
      endDate: null,
    })

    const event = {
      id: 'evt_1',
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_1',
          metadata: { tierCode: 'PLAN_PRO', venueId: 'venue_1', interval: 'month' },
        },
      },
    } as unknown as Stripe.Event

    await handleStripeWebhookEvent(event)

    expect(fulfillMock).toHaveBeenCalled()
    expect(reactivateMock).toHaveBeenCalledWith('venue_1')
  })

  /**
   * 🔴 11ª auditoría: consecuencia del arreglo de `fulfillPlanCheckout`. Al dejar de conceder el
   * plan sobre una suscripción muerta, el manejador devuelve `null` — y la reactivación de
   * asientos corría IGUAL con el venue del metadata. Habría devuelto los asientos que el tope
   * Gratis desactivó, por un plan que NO se concedió.
   */
  it('🔴 NO reactiva asientos cuando el checkout no concedió el plan (fulfillPlanCheckout devuelve null)', async () => {
    ;(prisma.webhookEvent.create as jest.Mock).mockResolvedValue({ id: 'whe_null' })
    ;(prisma.webhookEvent.update as jest.Mock).mockResolvedValue({})
    ;(prisma.venue.findUnique as jest.Mock).mockResolvedValue({ id: 'venue_1' })
    fulfillMock.mockResolvedValue(null)

    const event = {
      id: 'evt_null',
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_null',
          metadata: { tierCode: 'PLAN_PRO', venueId: 'venue_1', interval: 'month' },
        },
      },
    } as unknown as Stripe.Event

    await handleStripeWebhookEvent(event)

    expect(fulfillMock).toHaveBeenCalled()
    expect(reactivateMock).not.toHaveBeenCalled()
  })

  it('does NOT reactivate for a non-base-plan checkout (e.g. credit pack)', async () => {
    ;(prisma.webhookEvent.create as jest.Mock).mockResolvedValue({ id: 'whe_2' })
    ;(prisma.webhookEvent.update as jest.Mock).mockResolvedValue({})

    const event = {
      id: 'evt_2',
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_2',
          metadata: { type: 'credit_pack_purchase', venueId: 'venue_1', packId: 'pack_1' },
        },
      },
    } as unknown as Stripe.Event

    await handleStripeWebhookEvent(event)

    expect(fulfillMock).not.toHaveBeenCalled()
    expect(reactivateMock).not.toHaveBeenCalled()
  })
})
