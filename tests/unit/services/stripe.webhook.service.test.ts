/**
 * Critical Stripe Webhook Tests
 *
 * Tests for the most critical webhook functionality:
 * 1. Idempotency - Prevents duplicate processing
 * 2. Customer deletion - Proper cleanup
 * 3. Race conditions - Concurrent webhook handling
 */

import Stripe from 'stripe'
import prisma from '@/utils/prismaClient'

// Mock credit pack public service BEFORE importing webhook service to prevent Stripe SDK initialization error
jest.mock('@/services/dashboard/creditPack.public.service', () => ({
  __esModule: true,
  fulfillPurchase: jest.fn(),
}))

// 🔴 Codex R14: `customer.deleted` pregunta a Stripe qué suscripciones respaldaba ESE cliente (patrón local del
// archivo: `require('stripe')(...)`), así que el SDK se mockea aquí.
const listarSuscripciones = jest.fn().mockResolvedValue({ data: [] })
jest.mock('stripe', () => jest.fn().mockImplementation(() => ({ subscriptions: { list: (...a: unknown[]) => listarSuscripciones(...a) } })))

// Mock Stripe service BEFORE importing webhook service to prevent Stripe SDK initialization error
jest.mock('@/services/stripe.service', () => ({
  // 6ª auditoría: los handlers consultan el estado VIGENTE antes de activar.
  estadoDeLaSuscripcion: jest.fn().mockResolvedValue('active'),
  // 8ª auditoría: el handler lee la suscripción VIGENTE (status + trial_end). Este mock DELEGA en
  // `estadoDeLaSuscripcion`, así que un test que fije el estado controla los dos sin tocar nada más.
  // V5-A paso 6: la fila de plan sigue su camino sólo si la suscripción vende ese plan (por defecto, sí).
  suscripcionVendeElPlan: jest.fn().mockResolvedValue(true),
  entregarSuscripcionDePlan: jest.fn().mockResolvedValue(null),
  // Planes libres C6b: el escritor REAL que suelta el perfil borrado y lo guarda en los anteriores (sólo toca la base).
  retirarPerfilDeStripe: (...a: unknown[]) => jest.requireActual('@/services/stripe.service').retirarPerfilDeStripe(...a),
  suscripcionVigente: jest.fn(async function (this: unknown, id: string) {
    const m = jest.requireMock('@/services/stripe.service') as { estadoDeLaSuscripcion: jest.Mock }
    return { status: await m.estadoDeLaSuscripcion(id), trialEnd: null }
  }),
  __esModule: true,
  default: jest.fn(),
  // Codex r1 (17-oct): `trial_will_end` de planes decide con la suscripción VIGENTE, no con la foto del evento.
  stripe: { subscriptions: { retrieve: jest.fn() } },
  getOrCreateStripeCustomer: jest.fn(),
  createTrialSubscriptions: jest.fn(),
  cancelSubscription: jest.fn(),
  updatePaymentMethod: jest.fn(),
  createTrialSetupIntent: jest.fn(),
  convertTrialToPaid: jest.fn(),
  getCustomerInvoices: jest.fn(),
  getInvoicePdfUrl: jest.fn(),
  syncFeaturesToStripe: jest.fn(),
  createCustomerPortalSession: jest.fn(),
  // hz:025bca09:D1: la sesión del portal de Stripe (función suelta); la prueba ve a dónde llega cada liga.
  generateBillingPortalUrl: jest.fn().mockResolvedValue('https://billing.stripe.com/p/session/test_portal'),
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  handlePaymentFailure: jest.fn().mockImplementation(async (subscriptionId, attemptCount, context) => {
    // Mock implementation that updates venueFeature with payment failure tracking
    const prismaModule = require('@/utils/prismaClient')
    const prisma = prismaModule.default

    const venueFeature = await prisma.venueFeature.findFirst({
      where: { stripeSubscriptionId: subscriptionId },
    })

    if (venueFeature) {
      // Espeja el mecanismo REAL: la cobranza escribe con CAS (`updateMany` + `updatedAt`), no
      // con un `update` por id. Un mock que imita el mecanismo viejo deja de probar lo que corre.
      await prisma.venueFeature.updateMany({
        where: { id: venueFeature.id, updatedAt: venueFeature.updatedAt },
        data: {
          paymentFailureCount: attemptCount,
          lastPaymentAttempt: new Date(),
        },
      })
    }
  }),
}))

import {
  handleStripeWebhookEvent,
  handleCustomerDeleted,
  handleSubscriptionUpdated,
  handleSubscriptionTrialWillEnd,
  handleSubscriptionDeleted,
} from '@/services/stripe.webhook.service'

// Plan Básico (Task 6): el Básico publicado. Por defecto ninguno: los avisos de siempre no cambian.
const mockBasico = jest.fn().mockResolvedValue(null)
jest.mock('@/services/launchCampaigns/hybridCampaign.service', () => ({
  __esModule: true,
  getPublicBasicPlan: (...a: unknown[]) => mockBasico(...a),
}))
// La baja de la seat-cap no es lo que se prueba aquí.
jest.mock('@/services/dashboard/seatReconciliation.service', () => ({
  executeSeatReconciliation: jest.fn().mockResolvedValue(undefined),
}))

// Mock dependencies
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    hybridPurchase: { findUnique: jest.fn().mockResolvedValue(null) },
    hybridBillingOperation: { findFirst: jest.fn().mockResolvedValue(null) },
    billingObligationConflict: { findUnique: jest.fn() },
    webhookEvent: {
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    },
    venueFeature: {
      findFirst: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    hybridContract: { count: jest.fn().mockResolvedValue(0) },
    activityLog: { findFirst: jest.fn().mockResolvedValue(null), create: jest.fn().mockResolvedValue({}) },
    notificationPreference: { findUnique: jest.fn().mockResolvedValue(null) },
    staffVenue: {
      findMany: jest.fn(),
    },
    venue: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
  },
}))

// 🔴 Codex R14: `customer.deleted` escribe bajo el candado del negocio. El `tx` es el mismo cliente mockeado.
const prismaMockado = jest.requireMock('@/utils/prismaClient').default as Record<string, unknown>
prismaMockado.$transaction = (cb: (tx: unknown) => unknown) => cb(prismaMockado)
prismaMockado.$executeRaw = jest.fn()
prismaMockado.$queryRaw = jest.fn()

jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}))

jest.mock('@/services/email.service', () => ({
  __esModule: true,
  default: {
    sendTrialEndingEmail: jest.fn(),
    sendPlanRenewalReminderEmail: jest.fn(),
    sendPlanEndedEmail: jest.fn(),
  },
}))

jest.mock('@/services/dashboard/notification.dashboard.service', () => ({
  createNotification: jest.fn(),
}))

// B4 Task 2: la versión del editor que rige (nula = sin versión). Lo demás de planOffer, real.
const mockVersionQueCobra = jest.fn().mockResolvedValue(null)
jest.mock('@/services/billing/planOffer', () => ({
  ...jest.requireActual('@/services/billing/planOffer'),
  versionQueCobra: (...a: unknown[]) => mockVersionQueCobra(...a),
}))

// `trial_will_end` de planes: el monto es lo que Stripe de verdad cobrará (vista previa de la factura); `noHabraCobro` va real.
jest.mock('@/services/billing/siguienteCobro', () => ({
  ...jest.requireActual('@/services/billing/siguienteCobro'),
  montoDelSiguienteCobro: jest.fn(),
}))

// hz:e5b93316:D6 · ¿Stripe no tiene con qué cobrar? Por default, sí tiene.
jest.mock('@/services/billing/tarjetaQueCobraria', () => ({
  ...jest.requireActual('@/services/billing/tarjetaQueCobraria'),
  sinConQueCobrarla: jest.fn().mockResolvedValue(false),
}))

describe('Stripe Webhook Service - Critical Tests', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    ;(prisma.venueFeature.updateMany as jest.Mock)?.mockResolvedValue?.({ count: 1 })
    ;(prisma.venueFeature.updateMany as jest.Mock)?.mockResolvedValue?.({ count: 1 })
    // 🔴 `jest.clearAllMocks()` NO resetea implementaciones: sin esto, un `mockResolvedValue`
    // puesto dentro de un test se filtra a los siguientes de la suite. El default es «al corriente».
    ;(require('@/services/stripe.service').estadoDeLaSuscripcion as jest.Mock).mockResolvedValue('active')
    ;(require('@/services/stripe.service').suscripcionVigente as jest.Mock).mockResolvedValue({ status: 'active', trialEnd: null })
    // Default mock for webhookEvent.create - tests can override if needed
    ;(prisma.webhookEvent.create as jest.Mock).mockResolvedValue({
      id: 'webhook_default_id',
      stripeEventId: 'evt_default',
      eventType: 'default.event',
      status: 'PENDING',
    })
  })

  describe('🔒 TEST 1: Idempotency - Prevent Duplicate Processing', () => {
    it('should process webhook event only once when received twice', async () => {
      const mockEvent: Stripe.Event = {
        id: 'evt_test_123',
        object: 'event',
        type: 'customer.subscription.updated',
        created: Date.now() / 1000,
        livemode: false,
        pending_webhooks: 0,
        request: null,
        api_version: '2023-10-16',
        data: {
          object: {
            id: 'sub_test_123',
            status: 'active',
          } as Stripe.Subscription,
        },
      }

      // First call - should process
      ;(prisma.webhookEvent.create as jest.Mock).mockResolvedValueOnce({
        id: 'webhook_1',
        eventId: 'evt_test_123',
        type: 'customer.subscription.updated',
        processed: false,
        createdAt: new Date(),
      })
      ;(prisma.venueFeature.findFirst as jest.Mock).mockResolvedValueOnce({
        id: 'vf_1',
        venueId: 'venue_1',
        featureId: 'feature_1',
        active: false,
        feature: { id: 'feature_1', code: 'TEST_FEATURE', name: 'Test Feature' },
        venue: { id: 'venue_1', name: 'Test Venue', status: 'ACTIVE' },
      })
      ;(prisma.venueFeature.updateMany as jest.Mock).mockResolvedValueOnce({})
      ;(prisma.webhookEvent.update as jest.Mock).mockResolvedValueOnce({})

      await handleStripeWebhookEvent(mockEvent)

      expect(prisma.webhookEvent.create).toHaveBeenCalledTimes(1)
      expect(prisma.venueFeature.updateMany).toHaveBeenCalledTimes(1)

      // Second call - should skip (idempotency)
      const P2002Error = new Error('Unique constraint violation')
      ;(P2002Error as any).code = 'P2002'
      ;(prisma.webhookEvent.create as jest.Mock).mockRejectedValueOnce(P2002Error)

      await handleStripeWebhookEvent(mockEvent)

      // Should NOT process again
      expect(prisma.webhookEvent.create).toHaveBeenCalledTimes(2)
      expect(prisma.venueFeature.updateMany).toHaveBeenCalledTimes(1) // Still 1, not 2
    })

    it('should handle concurrent webhook processing without race conditions', async () => {
      const mockEvent: Stripe.Event = {
        id: 'evt_concurrent_123',
        object: 'event',
        type: 'customer.subscription.updated',
        created: Date.now() / 1000,
        livemode: false,
        pending_webhooks: 0,
        request: null,
        api_version: '2023-10-16',
        data: {
          object: {
            id: 'sub_test_123',
            status: 'active',
          } as Stripe.Subscription,
        },
      }

      // First call succeeds
      ;(prisma.webhookEvent.create as jest.Mock).mockResolvedValueOnce({
        id: 'webhook_1',
        eventId: 'evt_concurrent_123',
      })
      ;(prisma.venueFeature.findFirst as jest.Mock).mockResolvedValue({
        id: 'vf_1',
        venueId: 'venue_1',
        featureId: 'feature_1',
        active: false,
        feature: { code: 'TEST' },
        venue: { name: 'Test', status: 'ACTIVE' },
      })
      ;(prisma.venueFeature.updateMany as jest.Mock).mockResolvedValue({})
      ;(prisma.webhookEvent.update as jest.Mock).mockResolvedValue({})

      // Other 9 calls get P2002 (already processing)
      const P2002Error = new Error('Unique constraint violation')
      ;(P2002Error as any).code = 'P2002'
      for (let i = 0; i < 9; i++) {
        ;(prisma.webhookEvent.create as jest.Mock).mockRejectedValueOnce(P2002Error)
      }

      // Simulate 10 concurrent webhooks
      const promises = []
      for (let i = 0; i < 10; i++) {
        promises.push(handleStripeWebhookEvent(mockEvent))
      }

      await Promise.all(promises)

      // Only ONE should actually process
      expect(prisma.venueFeature.updateMany).toHaveBeenCalledTimes(1)
    })
  })

  describe('❌ TEST 2: Customer Deletion - Proper Cleanup', () => {
    it('should deactivate venue features when customer is deleted', async () => {
      const mockCustomer: Stripe.Customer = {
        id: 'cus_test_123',
        object: 'customer',
        email: 'test@example.com',
        name: 'Test Customer',
        created: Date.now() / 1000,
        livemode: false,
      } as Stripe.Customer

      // Mock venue with customer
      ;(prisma.venue.findFirst as jest.Mock).mockResolvedValueOnce({
        id: 'venue_1',
        name: 'Test Venue',
        slug: 'test-venue',
        stripeCustomerId: 'cus_test_123',
      })
      ;(prisma.venue.updateMany as jest.Mock).mockResolvedValueOnce({ count: 1 })
      ;(prisma.venueFeature.updateMany as jest.Mock).mockResolvedValueOnce({ count: 5 })
      listarSuscripciones.mockResolvedValueOnce({ data: [{ id: 'sub_a' }, { id: 'sub_b' }] })

      await handleCustomerDeleted(mockCustomer)

      // 🔴 Codex R14: el id se limpia CONDICIONADO a que siga siendo el borrado (si ya hay otro, no se pisa).
      expect(prisma.venue.updateMany).toHaveBeenCalledWith({
        where: { id: 'venue_1', stripeCustomerId: 'cus_test_123' },
        // Planes libres C6b: el perfil borrado queda en los anteriores, para que sus facturas se sigan conciliando.
        data: { stripeCustomerId: null, stripeCustomerIdsAnteriores: { push: 'cus_test_123' } },
      })

      // 🔴 Codex R14: sólo se retira lo que ESE cliente respaldaba, nunca todas las funciones activas del negocio.
      expect(prisma.venueFeature.updateMany).toHaveBeenCalledWith({
        where: {
          venueId: 'venue_1',
          active: true,
          stripeSubscriptionId: { in: ['sub_a', 'sub_b'] },
        },
        data: { active: false },
      })
    })

    it('🔴 R14: una cortesía SIN Stripe concedida mientras llegaba el aviso no se apaga', async () => {
      ;(prisma.venue.findFirst as jest.Mock).mockResolvedValueOnce({ id: 'venue_1', name: 'V', slug: 'v' })
      ;(prisma.venue.updateMany as jest.Mock).mockResolvedValueOnce({ count: 1 })
      listarSuscripciones.mockResolvedValueOnce({ data: [] })

      await handleCustomerDeleted({ id: 'cus_x', object: 'customer' } as Stripe.Customer)

      // Sin suscripciones del cliente borrado no hay NADA demostrablemente respaldado por él: no se apaga ninguna fila.
      expect(prisma.venueFeature.updateMany).not.toHaveBeenCalled()
    })

    it('🔴 R14: si no se puede preguntar a Stripe, no se retira nada (no poder ver ≠ no respaldaba)', async () => {
      ;(prisma.venue.findFirst as jest.Mock).mockResolvedValueOnce({ id: 'venue_1', name: 'V', slug: 'v' })
      ;(prisma.venue.updateMany as jest.Mock).mockResolvedValueOnce({ count: 1 })
      listarSuscripciones.mockRejectedValueOnce(new Error('timeout'))

      await handleCustomerDeleted({ id: 'cus_y', object: 'customer' } as Stripe.Customer)

      expect(prisma.venueFeature.updateMany).not.toHaveBeenCalled()
    })

    it('(Codex C r2 #4, r3 #1) si el aviso soltó el perfil, deja en la bitácora DE PLATAFORMA (venueId null, el negocio en data) la misma acción que el alta, sin persona y con origen webhook; si no lo soltó, nada', async () => {
      // `logAction` va mockeado en el setup global de las pruebas.
      const { logAction } = jest.requireMock('@/services/dashboard/activity-log.service') as { logAction: jest.Mock }
      logAction.mockClear()
      ;(prisma.venue.findFirst as jest.Mock).mockResolvedValueOnce({ id: 'venue_1', name: 'V', slug: 'v' })
      ;(prisma.venue.updateMany as jest.Mock).mockResolvedValueOnce({ count: 1 })
      listarSuscripciones.mockResolvedValueOnce({ data: [] })

      await handleCustomerDeleted({ id: 'cus_z', object: 'customer' } as Stripe.Customer)

      expect(logAction).toHaveBeenCalledTimes(1)
      expect(logAction).toHaveBeenCalledWith({
        staffId: null,
        // r3 #1: a nivel de plataforma; con `venueId` saldría en la «Bitácora» del DUEÑO, que en develop no la tenía.
        venueId: null,
        action: 'STRIPE_CUSTOMER_RELEASED_DELETED',
        entity: 'Venue',
        entityId: 'venue_1',
        data: { customerId: 'cus_z', origen: 'webhook', venueId: 'venue_1' },
      })

      // El negocio ya tiene otro perfil (el CAS no tocó nada): no hay nada que anotar.
      logAction.mockClear()
      ;(prisma.venue.findFirst as jest.Mock).mockResolvedValueOnce({ id: 'venue_1', name: 'V', slug: 'v' })
      ;(prisma.venue.updateMany as jest.Mock).mockResolvedValueOnce({ count: 0 })
      listarSuscripciones.mockResolvedValueOnce({ data: [] })
      await handleCustomerDeleted({ id: 'cus_z', object: 'customer' } as Stripe.Customer)
      expect(logAction).not.toHaveBeenCalled()
    })

    it('should handle missing venue gracefully', async () => {
      const mockCustomer: Stripe.Customer = {
        id: 'cus_orphaned_123',
        object: 'customer',
        email: 'orphaned@example.com',
        created: Date.now() / 1000,
        livemode: false,
      } as Stripe.Customer

      // No venue found
      ;(prisma.venue.findFirst as jest.Mock).mockResolvedValueOnce(null)

      await handleCustomerDeleted(mockCustomer)

      // Should NOT throw error, just log warning
      expect(prisma.venue.updateMany).not.toHaveBeenCalled()
      expect(prisma.venueFeature.updateMany).not.toHaveBeenCalled()
    })
  })

  describe('⏰ TEST 3: Subscription Status Updates', () => {
    it('should activate feature when subscription becomes active', async () => {
      const mockSubscription = {
        id: 'sub_active_123',
        object: 'subscription',
        status: 'active',
        current_period_end: Math.floor(Date.now() / 1000) + 86400 * 30, // 30 days from now
        created: Date.now() / 1000,
        customer: 'cus_123',
        livemode: false,
      } as unknown as Stripe.Subscription

      ;(prisma.venueFeature.findFirst as jest.Mock).mockResolvedValueOnce({
        id: 'vf_1',
        venueId: 'venue_1',
        featureId: 'feature_1',
        active: false,
        feature: { id: 'feature_1', code: 'TEST_FEATURE', name: 'Test Feature' },
        venue: { id: 'venue_1', name: 'Test Venue', status: 'ACTIVE' },
      })
      ;(prisma.venueFeature.updateMany as jest.Mock).mockResolvedValueOnce({})

      // El estado vigente refleja el status del propio objeto: es el escenario realista.
      // Las DIVERGENCIAS (aviso atrasado) se prueban a proposito en stripe.webhook.reactivacion.test.ts
      ;(require('@/services/stripe.service').estadoDeLaSuscripcion as jest.Mock).mockResolvedValue((mockSubscription as any).status)
      // …y el trial_end vigente es el del propio objeto (el handler ya no usa el del evento)
      ;(require('@/services/stripe.service').suscripcionVigente as jest.Mock).mockResolvedValue({
        status: (mockSubscription as any).status,
        trialEnd: (mockSubscription as any).trial_end ? new Date((mockSubscription as any).trial_end * 1000) : null,
      })
      await handleSubscriptionUpdated(mockSubscription)

      // Should activate feature with no expiration (paid subscription).
      // 🔴 Desde la 2ª auditoría de Codex (18-sep) también suelta el candado de suspensión: este
      // evento puede ser el ÚNICO que llegue al recuperarse un pago, y `suspendedAt` es candado
      // duro en el resolver (`basePlan.service.ts:91`). Ver stripe.webhook.reactivacion.test.ts.
      expect(prisma.venueFeature.updateMany).toHaveBeenCalledWith({
        where: expect.objectContaining({ id: 'vf_1' }),
        data: {
          active: true,
          endDate: null, // null = paid subscription forever
          suspendedAt: null,
          paymentFailureCount: 0,
          gracePeriodEndsAt: null,
        },
      })
    })

    it('should deactivate feature when subscription is canceled', async () => {
      const mockSubscription = {
        id: 'sub_canceled_123',
        object: 'subscription',
        status: 'canceled',
        current_period_end: Math.floor(Date.now() / 1000),
        created: Date.now() / 1000,
        customer: 'cus_123',
        livemode: false,
      } as unknown as Stripe.Subscription

      ;(prisma.venueFeature.findFirst as jest.Mock).mockResolvedValueOnce({
        id: 'vf_1',
        venueId: 'venue_1',
        featureId: 'feature_1',
        active: true,
        feature: { id: 'feature_1', code: 'TEST_FEATURE', name: 'Test Feature' },
        venue: { id: 'venue_1', name: 'Test Venue', status: 'ACTIVE' },
      })
      ;(prisma.venueFeature.updateMany as jest.Mock).mockResolvedValueOnce({})

      // El estado vigente refleja el status del propio objeto: es el escenario realista.
      // Las DIVERGENCIAS (aviso atrasado) se prueban a proposito en stripe.webhook.reactivacion.test.ts
      ;(require('@/services/stripe.service').estadoDeLaSuscripcion as jest.Mock).mockResolvedValue((mockSubscription as any).status)
      // …y el trial_end vigente es el del propio objeto (el handler ya no usa el del evento)
      ;(require('@/services/stripe.service').suscripcionVigente as jest.Mock).mockResolvedValue({
        status: (mockSubscription as any).status,
        trialEnd: (mockSubscription as any).trial_end ? new Date((mockSubscription as any).trial_end * 1000) : null,
      })
      await handleSubscriptionUpdated(mockSubscription)

      // Should deactivate feature
      expect(prisma.venueFeature.updateMany).toHaveBeenCalledWith({
        where: expect.objectContaining({ id: 'vf_1' }),
        data: {
          active: false,
        },
      })
    })

    it('should set trial endDate when subscription is trialing', async () => {
      const trialEnd = Math.floor(Date.now() / 1000) + 86400 * 5 // 5 days from now
      const mockSubscription = {
        id: 'sub_trial_123',
        object: 'subscription',
        status: 'trialing',
        trial_end: trialEnd,
        current_period_end: Math.floor(Date.now() / 1000) + 86400 * 30,
        created: Date.now() / 1000,
        customer: 'cus_123',
        livemode: false,
      } as unknown as Stripe.Subscription

      ;(prisma.venueFeature.findFirst as jest.Mock).mockResolvedValueOnce({
        id: 'vf_1',
        venueId: 'venue_1',
        featureId: 'feature_1',
        active: false,
        feature: { id: 'feature_1', code: 'TEST_FEATURE', name: 'Test Feature' },
        venue: { id: 'venue_1', name: 'Test Venue', status: 'ACTIVE' },
      })
      ;(prisma.venueFeature.updateMany as jest.Mock).mockResolvedValueOnce({})

      // El estado vigente refleja el status del propio objeto: es el escenario realista.
      // Las DIVERGENCIAS (aviso atrasado) se prueban a proposito en stripe.webhook.reactivacion.test.ts
      ;(require('@/services/stripe.service').estadoDeLaSuscripcion as jest.Mock).mockResolvedValue((mockSubscription as any).status)
      // …y el trial_end vigente es el del propio objeto (el handler ya no usa el del evento)
      ;(require('@/services/stripe.service').suscripcionVigente as jest.Mock).mockResolvedValue({
        status: (mockSubscription as any).status,
        trialEnd: (mockSubscription as any).trial_end ? new Date((mockSubscription as any).trial_end * 1000) : null,
      })
      await handleSubscriptionUpdated(mockSubscription)

      // Should activate with trial endDate
      expect(prisma.venueFeature.updateMany).toHaveBeenCalledWith({
        where: expect.objectContaining({ id: 'vf_1' }),
        data: {
          active: true,
          endDate: new Date(trialEnd * 1000), // Convert to Date object
        },
      })
    })

    it('should handle past_due status without deactivating', async () => {
      const mockSubscription = {
        id: 'sub_past_due_123',
        object: 'subscription',
        status: 'past_due',
        created: Date.now() / 1000,
        customer: 'cus_123',
        livemode: false,
      } as unknown as Stripe.Subscription

      ;(prisma.venueFeature.findFirst as jest.Mock).mockResolvedValueOnce({
        id: 'vf_1',
        venueId: 'venue_1',
        featureId: 'feature_1',
        active: true,
        feature: { code: 'TEST' },
        venue: { name: 'Test', status: 'ACTIVE' },
      })

      // El estado vigente refleja el status del propio objeto: es el escenario realista.
      // Las DIVERGENCIAS (aviso atrasado) se prueban a proposito en stripe.webhook.reactivacion.test.ts
      ;(require('@/services/stripe.service').estadoDeLaSuscripcion as jest.Mock).mockResolvedValue((mockSubscription as any).status)
      // …y el trial_end vigente es el del propio objeto (el handler ya no usa el del evento)
      ;(require('@/services/stripe.service').suscripcionVigente as jest.Mock).mockResolvedValue({
        status: (mockSubscription as any).status,
        trialEnd: (mockSubscription as any).trial_end ? new Date((mockSubscription as any).trial_end * 1000) : null,
      })
      await handleSubscriptionUpdated(mockSubscription)

      // Should NOT deactivate - Stripe will retry payment
      expect(prisma.venueFeature.updateMany).not.toHaveBeenCalled()
    })

    it('should handle incomplete subscription status', async () => {
      const mockSubscription = {
        id: 'sub_incomplete_123',
        object: 'subscription',
        status: 'incomplete',
        created: Date.now() / 1000,
        customer: 'cus_123',
        livemode: false,
      } as unknown as Stripe.Subscription

      ;(prisma.venueFeature.findFirst as jest.Mock).mockResolvedValueOnce({
        id: 'vf_1',
        venueId: 'venue_1',
        featureId: 'feature_1',
        active: true,
        feature: { code: 'TEST' },
        venue: { name: 'Test', status: 'ACTIVE' },
      })
      ;(prisma.venueFeature.updateMany as jest.Mock).mockResolvedValueOnce({})

      // El estado vigente refleja el status del propio objeto: es el escenario realista.
      // Las DIVERGENCIAS (aviso atrasado) se prueban a proposito en stripe.webhook.reactivacion.test.ts
      ;(require('@/services/stripe.service').estadoDeLaSuscripcion as jest.Mock).mockResolvedValue((mockSubscription as any).status)
      // …y el trial_end vigente es el del propio objeto (el handler ya no usa el del evento)
      ;(require('@/services/stripe.service').suscripcionVigente as jest.Mock).mockResolvedValue({
        status: (mockSubscription as any).status,
        trialEnd: (mockSubscription as any).trial_end ? new Date((mockSubscription as any).trial_end * 1000) : null,
      })
      await handleSubscriptionUpdated(mockSubscription)

      // Should deactivate incomplete subscription
      expect(prisma.venueFeature.updateMany).toHaveBeenCalledWith({
        where: expect.objectContaining({ id: 'vf_1' }),
        data: { active: false },
      })
    })
  })

  describe('💰 TEST 4: Invoice Payment Events', () => {
    it('should handle invoice payment succeeded', async () => {
      const mockInvoice = {
        id: 'in_success_123',
        object: 'invoice',
        subscription: 'sub_123',
        amount_paid: 9999, // $99.99 in cents
        currency: 'usd',
      } as any

      ;(prisma.venueFeature.findFirst as jest.Mock).mockResolvedValueOnce({
        id: 'vf_1',
        venueId: 'venue_1',
        active: false, // Was inactive
        feature: { code: 'TEST' },
        venue: { name: 'Test', status: 'ACTIVE' },
      })
      ;(prisma.venueFeature.updateMany as jest.Mock).mockResolvedValueOnce({})

      await handleStripeWebhookEvent({
        id: 'evt_payment_success',
        object: 'event',
        type: 'invoice.payment_succeeded',
        created: Date.now() / 1000,
        livemode: false,
        pending_webhooks: 0,
        request: null,
        api_version: '2023-10-16',
        data: { object: mockInvoice },
      } as Stripe.Event)

      // Should reactivate feature after payment
      expect(prisma.venueFeature.updateMany).toHaveBeenCalledWith({
        where: expect.objectContaining({ id: 'vf_1' }),
        // 🔴 Desde el 18-sep la reactivación limpia TAMBIÉN la suspensión. `active: true` solo no
        // devolvía el acceso: el resolver trata `suspendedAt` como candado duro, así que el negocio
        // pagaba y seguía bloqueado (auditoría de Codex, hallazgo #11). Esta aserción fijaba la
        // forma vieja; ahora fija la que de verdad devuelve el servicio.
        data: { active: true, endDate: null, suspendedAt: null, paymentFailureCount: 0, gracePeriodEndsAt: null },
      })
    })

    it('should handle invoice payment failed with attempt tracking', async () => {
      const mockInvoice = {
        id: 'in_failed_123',
        object: 'invoice',
        subscription: 'sub_123',
        attempt_count: 2,
      } as any

      const mockVenueFeature = {
        id: 'vf_1',
        venueId: 'venue_1',
        active: true,
        feature: { code: 'TEST', name: 'Test Feature' },
        venue: {
          name: 'Test Venue',
          status: 'ACTIVE',
          organization: {
            email: 'test@example.com',
            stripeCustomerId: 'cus_test123',
          },
        },
      }

      // Mock all database queries (persist across all calls)
      ;(prisma.venueFeature.findFirst as jest.Mock).mockResolvedValue(mockVenueFeature)
      ;(prisma.staffVenue.findMany as jest.Mock).mockResolvedValue([])
      ;(prisma.venue.findUnique as jest.Mock).mockResolvedValue({ slug: 'test-venue' })
      ;(prisma.venueFeature.updateMany as jest.Mock).mockResolvedValue(mockVenueFeature)

      await handleStripeWebhookEvent({
        id: 'evt_payment_failed',
        object: 'event',
        type: 'invoice.payment_failed',
        created: Date.now() / 1000,
        livemode: false,
        pending_webhooks: 0,
        request: null,
        api_version: '2023-10-16',
        data: { object: mockInvoice },
      } as Stripe.Event)

      // Should track payment failure (attempt count 2)
      expect(prisma.venueFeature.updateMany).toHaveBeenCalledWith({
        where: expect.objectContaining({ id: 'vf_1' }),
        data: expect.objectContaining({
          paymentFailureCount: 2,
          lastPaymentAttempt: expect.any(Date),
        }),
      })
    })
  })

  describe('B4 · el aviso de pago rechazado de un plan lleva el nombre del editor', () => {
    const pagoRechazado = async (code: string, name: string) => {
      const mockVenueFeature = {
        id: 'vf_1',
        venueId: 'venue_1',
        active: true,
        feature: { code, name },
        venue: { name: 'Test Venue', status: 'ACTIVE', organization: { email: 'test@example.com', stripeCustomerId: 'cus_test123' } },
      }
      ;(prisma.venueFeature.findFirst as jest.Mock).mockResolvedValue(mockVenueFeature)
      ;(prisma.staffVenue.findMany as jest.Mock).mockResolvedValue([
        { staff: { id: 'st_1', email: 'o@x.com', firstName: 'A', lastName: 'B' } },
      ])
      ;(prisma.venue.findUnique as jest.Mock).mockResolvedValue({ slug: 'test-venue' })
      ;(prisma.venueFeature.updateMany as jest.Mock).mockResolvedValue(mockVenueFeature)
      const createNotification = jest.requireMock('@/services/dashboard/notification.dashboard.service').createNotification as jest.Mock
      createNotification.mockClear()
      await handleStripeWebhookEvent({
        id: 'evt_payment_failed_b4',
        object: 'event',
        type: 'invoice.payment_failed',
        created: Date.now() / 1000,
        livemode: false,
        pending_webhooks: 0,
        request: null,
        api_version: '2023-10-16',
        data: { object: { id: 'in_failed_b4', object: 'invoice', subscription: 'sub_123', attempt_count: 1 } },
      } as unknown as Stripe.Event)
      return createNotification
    }
    afterEach(() => mockVersionQueCobra.mockResolvedValue(null))

    it('con la v2 «Plus»: «Pago rechazado - Plan Avoqado Plus»; sin versión, el Feature.name de hoy', async () => {
      mockVersionQueCobra.mockResolvedValue({
        definition: { FREE: { displayName: 'Gratis' }, PRO: { displayName: 'Plus' }, PREMIUM: { displayName: 'Premium' } },
      })
      const conV2 = await pagoRechazado('PLAN_PRO', 'Plan Avoqado Pro')
      expect(conV2).toHaveBeenCalledWith(expect.objectContaining({ title: '🚨 Pago rechazado - Plan Avoqado Plus' }))
      mockVersionQueCobra.mockResolvedValue(null)
      const sinV = await pagoRechazado('PLAN_PRO', 'Plan Avoqado Pro')
      expect(sinV).toHaveBeenCalledWith(expect.objectContaining({ title: '🚨 Pago rechazado - Plan Avoqado Pro' }))
    })

    // hz:e67a0fbc:D1: a un OWNER/ADMIN dado de baja (en la sucursal o su cuenta) no le llega el aviso de pago rechazado.
    it('sólo busca a OWNER/ADMIN activos con la cuenta activa', async () => {
      ;(prisma.staffVenue.findMany as jest.Mock).mockClear()
      await pagoRechazado('CHATBOT', 'Chatbot')
      expect(prisma.staffVenue.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ venueId: 'venue_1', active: true, staff: { active: true } }),
        }),
      )
    })

    it('una función que no es plan nunca cambia de nombre, aunque haya versión', async () => {
      mockVersionQueCobra.mockResolvedValue({
        definition: { FREE: { displayName: 'Gratis' }, PRO: { displayName: 'Plus' }, PREMIUM: { displayName: 'Premium' } },
      })
      const n = await pagoRechazado('CHATBOT', 'Chatbot')
      expect(n).toHaveBeenCalledWith(expect.objectContaining({ title: '🚨 Pago rechazado - Chatbot' }))
    })
  })

  describe('⚠️ TEST 5: Error Handling & Edge Cases', () => {
    it('should handle subscription not found in database', async () => {
      const mockSubscription = {
        id: 'sub_orphaned_123',
        object: 'subscription',
        status: 'active',
      } as Stripe.Subscription

      // VenueFeature not found
      ;(prisma.venueFeature.findFirst as jest.Mock).mockResolvedValueOnce(null)

      // El estado vigente refleja el status del propio objeto: es el escenario realista.
      // Las DIVERGENCIAS (aviso atrasado) se prueban a proposito en stripe.webhook.reactivacion.test.ts
      ;(require('@/services/stripe.service').estadoDeLaSuscripcion as jest.Mock).mockResolvedValue((mockSubscription as any).status)
      // …y el trial_end vigente es el del propio objeto (el handler ya no usa el del evento)
      ;(require('@/services/stripe.service').suscripcionVigente as jest.Mock).mockResolvedValue({
        status: (mockSubscription as any).status,
        trialEnd: (mockSubscription as any).trial_end ? new Date((mockSubscription as any).trial_end * 1000) : null,
      })
      await handleSubscriptionUpdated(mockSubscription)

      // Should NOT throw error, just log warning
      expect(prisma.venueFeature.updateMany).not.toHaveBeenCalled()
    })

    it('should track failed webhook processing with retry count', async () => {
      const mockEvent: Stripe.Event = {
        id: 'evt_error_123',
        object: 'event',
        type: 'customer.subscription.updated',
        created: Date.now() / 1000,
        livemode: false,
        pending_webhooks: 0,
        request: null,
        api_version: '2023-10-16',
        data: {
          object: {
            id: 'sub_error_123',
            status: 'active',
          } as Stripe.Subscription,
        },
      }

      // Mock: Event creation succeeds
      ;(prisma.webhookEvent.create as jest.Mock).mockResolvedValueOnce({
        id: 'webhook_1',
        eventId: 'evt_error_123',
      })

      // Mock: VenueFeature query throws error
      ;(prisma.venueFeature.findFirst as jest.Mock).mockRejectedValueOnce(new Error('Database connection failed'))

      // Mock: Failure tracking
      ;(prisma.webhookEvent.update as jest.Mock).mockResolvedValueOnce({})
      ;(prisma.webhookEvent.findUnique as jest.Mock).mockResolvedValueOnce({
        eventId: 'evt_error_123',
        retryCount: 1,
      })

      await expect(handleStripeWebhookEvent(mockEvent)).rejects.toThrow('Database connection failed')

      // Should track failure
      expect(prisma.webhookEvent.update).toHaveBeenCalledWith({
        where: { id: 'webhook_1' },
        data: {
          status: 'FAILED',
          errorMessage: 'Database connection failed',
          processingTime: expect.any(Number),
          retryCount: { increment: 1 },
          leaseUntil: null,
        },
      })
    })

    it('should alert when webhook fails 3+ times', async () => {
      const mockEvent: Stripe.Event = {
        id: 'evt_critical_failure',
        object: 'event',
        type: 'customer.subscription.updated',
        created: Date.now() / 1000,
        livemode: false,
        pending_webhooks: 0,
        request: null,
        api_version: '2023-10-16',
        data: {
          object: {
            id: 'sub_123',
            status: 'active',
          } as Stripe.Subscription,
        },
      }

      ;(prisma.webhookEvent.create as jest.Mock).mockResolvedValueOnce({
        id: 'webhook_1',
        eventId: 'evt_critical_failure',
      })
      ;(prisma.venueFeature.findFirst as jest.Mock).mockRejectedValueOnce(new Error('Critical error'))
      ;(prisma.webhookEvent.update as jest.Mock).mockResolvedValueOnce({})

      // Mock: 3 retries already happened
      ;(prisma.webhookEvent.findUnique as jest.Mock).mockResolvedValueOnce({
        eventId: 'evt_critical_failure',
        retryCount: 3, // Critical threshold
      })

      await expect(handleStripeWebhookEvent(mockEvent)).rejects.toThrow('Critical error')

      // Should log critical alert (in production: send to PagerDuty/Slack)
      // Verify it checked retry count
      expect(prisma.webhookEvent.findUnique).toHaveBeenCalledWith({
        where: { id: 'webhook_1' },
        select: { retryCount: true },
      })
    })

    it('should handle database error when tracking failure', async () => {
      const mockEvent: Stripe.Event = {
        id: 'evt_db_error',
        object: 'event',
        type: 'customer.subscription.updated',
        created: Date.now() / 1000,
        livemode: false,
        pending_webhooks: 0,
        request: null,
        api_version: '2023-10-16',
        data: {
          object: {
            id: 'sub_123',
            status: 'active',
          } as Stripe.Subscription,
        },
      }

      ;(prisma.webhookEvent.create as jest.Mock).mockResolvedValueOnce({
        id: 'webhook_1',
        eventId: 'evt_db_error',
      })
      ;(prisma.venueFeature.findFirst as jest.Mock).mockRejectedValueOnce(new Error('Processing error'))

      // Database update fails when tracking error
      ;(prisma.webhookEvent.update as jest.Mock).mockRejectedValueOnce(new Error('Database write failed'))

      await expect(handleStripeWebhookEvent(mockEvent)).rejects.toThrow('Processing error')

      // Should NOT throw secondary error, just log warning
      expect(prisma.webhookEvent.update).toHaveBeenCalled()
    })
  })

  describe('🔔 TEST 6: Trial Will End Event', () => {
    it('should send notifications when trial is ending', async () => {
      const trialEnd = Math.floor(Date.now() / 1000) + 86400 * 3 // 3 days from now
      const mockSubscription = {
        id: 'sub_trial_ending',
        object: 'subscription',
        status: 'trialing',
        trial_end: trialEnd,
      } as Stripe.Subscription

      const mockStaffMembers = [
        {
          staff: {
            id: 'staff_1',
            email: 'owner@test.com',
            firstName: 'John',
            lastName: 'Doe',
          },
        },
      ]

      ;(prisma.venueFeature.findFirst as jest.Mock).mockResolvedValueOnce({
        id: 'vf_1',
        venueId: 'venue_1',
        feature: { name: 'Analytics', code: 'ANALYTICS' },
        venue: { name: 'Test Venue', status: 'ACTIVE' },
      })

      // Mock staff query for notifications
      ;(prisma as any).staffVenue = {
        findMany: jest.fn().mockResolvedValueOnce(mockStaffMembers),
      }

      const mockCreateNotification = jest.fn().mockResolvedValue({})
      const mockSendEmail = jest.fn().mockResolvedValue(true)

      // Mock notification service
      jest.doMock('@/services/dashboard/notification.dashboard.service', () => ({
        createNotification: mockCreateNotification,
      }))

      // Mock email service
      jest.doMock('@/services/email.service', () => ({
        __esModule: true,
        default: {
          sendTrialEndingEmail: mockSendEmail,
        },
      }))

      await handleStripeWebhookEvent({
        id: 'evt_trial_ending',
        object: 'event',
        type: 'customer.subscription.trial_will_end',
        created: Date.now() / 1000,
        livemode: false,
        pending_webhooks: 0,
        request: null,
        api_version: '2023-10-16',
        data: { object: mockSubscription },
      } as Stripe.Event)

      // Should process event successfully
      expect(prisma.venueFeature.findFirst).toHaveBeenCalled()
    })
  })

  describe('🔔 TEST 6b: trial_will_end de planes habla del cobro, no de desactivar funciones', () => {
    // 21-oct-2026 02:00 UTC = 20-oct 20:00 en Ciudad de México (UTC-6): con la zona del negocio el día es el 20.
    const TRIAL_END_S = Date.UTC(2026, 9, 21, 2, 0, 0) / 1000
    const emailService = jest.requireMock('@/services/email.service').default as {
      sendTrialEndingEmail: jest.Mock
      sendPlanRenewalReminderEmail: jest.Mock
    }
    const { createNotification } = jest.requireMock('@/services/dashboard/notification.dashboard.service') as {
      createNotification: jest.Mock
    }
    const { montoDelSiguienteCobro } = jest.requireMock('@/services/billing/siguienteCobro') as { montoDelSiguienteCobro: jest.Mock }
    let nowSpy: jest.SpyInstance

    const buildSub = (over: Record<string, unknown> = {}) =>
      ({
        id: 'sub_plan_trial',
        object: 'subscription',
        status: 'trialing',
        trial_end: TRIAL_END_S,
        cancel_at_period_end: false,
        cancel_at: null,
        items: { data: [{ price: { recurring: { interval: 'month' } } }] },
        ...over,
      }) as unknown as Stripe.Subscription

    // La suscripción que Stripe devuelve HOY. Por defecto es la misma foto del evento; las pruebas de Codex r1 la separan.
    const { retrieve } = (jest.requireMock('@/services/stripe.service') as { stripe: { subscriptions: { retrieve: jest.Mock } } }).stripe
      .subscriptions
    const trialWillEnd = (evento: Stripe.Subscription, vigente: Stripe.Subscription = evento) => {
      retrieve.mockResolvedValue(vigente)
      return handleSubscriptionTrialWillEnd(evento)
    }

    const givenFeature = (code: string, name: string, venueOver: Record<string, unknown> = {}) =>
      (prisma.venueFeature.findFirst as jest.Mock).mockResolvedValueOnce({
        id: 'vf_1',
        venueId: 'venue_1',
        feature: { code, name },
        venue: { name: 'Test Venue', status: 'ACTIVE', slug: 'test-venue', timezone: 'America/Mexico_City', ...venueOver },
      })

    beforeEach(() => {
      ;(prisma.staffVenue.findMany as jest.Mock).mockResolvedValue([
        { staff: { id: 'staff_1', email: 'staff1@test.com', firstName: 'A', lastName: 'B' } },
        { staff: { id: 'staff_2', email: 'staff2@test.com', firstName: 'C', lastName: 'D' } },
      ])
      // resolvePlanNotificationTarget (real): destinatario = el correo del negocio.
      ;(prisma.venue.findUnique as jest.Mock).mockResolvedValue({
        name: 'Test Venue',
        email: 'negocio@test.com',
        language: 'es',
        organization: null,
        staff: [],
      })
      createNotification.mockResolvedValue({})
      emailService.sendPlanRenewalReminderEmail.mockResolvedValue(true)
      emailService.sendTrialEndingEmail.mockResolvedValue(true)
      montoDelSiguienteCobro.mockResolvedValue(115884)
      // «Ahora» fijo: 18-oct-2026, tres días antes del fin de la prueba (el reloj real haría caducar estas pruebas).
      nowSpy = jest.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 9, 18, 12, 0, 0))
    })

    afterEach(() => nowSpy.mockRestore())

    it('PLAN_PRO: manda el aviso de fin de prueba con el monto real y NO el correo de «desactivar»', async () => {
      givenFeature('PLAN_PRO', 'Avoqado Pro')

      await trialWillEnd(buildSub())

      expect(montoDelSiguienteCobro).toHaveBeenCalledWith(expect.anything(), 'sub_plan_trial')
      // Un solo correo por suscripción (no uno por cada OWNER/ADMIN), al destinatario resuelto del negocio.
      expect(emailService.sendPlanRenewalReminderEmail).toHaveBeenCalledTimes(1)
      expect(emailService.sendPlanRenewalReminderEmail).toHaveBeenCalledWith(
        'negocio@test.com',
        expect.objectContaining({
          locale: 'es',
          venueName: 'Test Venue',
          interval: 'monthly',
          renewalDate: new Date(TRIAL_END_S * 1000),
          amountCents: 115884,
          planName: 'Pro',
          isTrialEnd: true,
          timeZone: 'America/Mexico_City',
          billingPortalUrl: expect.stringContaining('/venues/test-venue/settings/billing/subscriptions'),
        }),
      )
      expect(emailService.sendTrialEndingEmail).not.toHaveBeenCalled()
    })

    it.each([
      ['con monto', 115884, 'termina el 20 de octubre de 2026 y no tienes una tarjeta guardada para seguir por $1,158.84.'],
      ['sin monto', null, 'termina el 20 de octubre de 2026 y no tienes una tarjeta guardada para seguir.'],
    ])('PLAN_PRO y la dueña borró su única tarjeta (%s): ningún aviso promete cobrarle a «tu tarjeta»', async (_caso, monto, texto) => {
      const { sinConQueCobrarla } = jest.requireMock('@/services/billing/tarjetaQueCobraria') as { sinConQueCobrarla: jest.Mock }
      sinConQueCobrarla.mockResolvedValueOnce(true)
      montoDelSiguienteCobro.mockResolvedValue(monto)
      givenFeature('PLAN_PRO', 'Avoqado Pro')

      await trialWillEnd(buildSub())

      expect(sinConQueCobrarla).toHaveBeenCalledTimes(1)
      const { message } = createNotification.mock.calls[0][0]
      expect(message).toBe(`Tu prueba de Avoqado Pro ${texto} Guarda una antes de ese día para no perder tu plan.`)
      // Sin monto el correo no sale (como hoy); con monto dice que falta una tarjeta.
      if (monto === null) expect(emailService.sendPlanRenewalReminderEmail).not.toHaveBeenCalled()
      else expect(emailService.sendPlanRenewalReminderEmail.mock.calls[0][1]).toMatchObject({ isTrialEnd: true, sinTarjeta: true })
    })

    it('PLAN_PRO: el aviso en la app dice el cobro, con fecha en la zona del negocio, y no «Actualiza tu método de pago»', async () => {
      givenFeature('PLAN_PRO', 'Avoqado Pro')

      await trialWillEnd(buildSub())

      expect(createNotification).toHaveBeenCalledTimes(2) // uno por OWNER/ADMIN
      const call = createNotification.mock.calls[0][0]
      expect(call.message).toBe(
        'Tu prueba de Avoqado Pro termina el 20 de octubre de 2026. Ese día cobraremos $1,158.84 a tu tarjeta; cancela antes desde Facturación si no quieres continuar.',
      )
      expect(call.message).not.toContain('Actualiza tu método de pago')
      // 🔴 El canal EMAIL de createNotification mandaría ESTE texto por correo a cada persona aparte del correo del plan.
      expect(call.channels).toEqual(['IN_APP'])
    })

    // Plan Básico (Codex r3 #12): el fin de prueba de un Pro normal también ofrece el Básico.
    it('🔴 Básico: el fin de prueba de un Pro normal lleva el bloque del Básico, sin tocar el monto real', async () => {
      mockBasico.mockResolvedValueOnce({ priceWithTax: '578.84', priceWithoutTax: '499.00' })
      givenFeature('PLAN_PRO', 'Avoqado Pro')

      await trialWillEnd(buildSub())

      expect(emailService.sendPlanRenewalReminderEmail).toHaveBeenCalledWith(
        'negocio@test.com',
        expect.objectContaining({
          amountCents: 115884,
          isTrialEnd: true,
          basicOffer: { priceWithoutTaxCents: 49900, reason: 'TRIAL_ENDS' },
        }),
      )
    })

    it('🔴 revisión #2: prueba con un descuento que no se entiende (dos apilados) → sin bloque del Básico', async () => {
      // Con Básico publicado (si no, la prueba no probaría nada); se regresa a «sin Básico» al final.
      mockBasico.mockResolvedValue({ priceWithTax: '578.84', priceWithoutTax: '499.00' })
      givenFeature('PLAN_PRO', 'Avoqado Pro')
      const fin = TRIAL_END_S + 60 * 86400
      await trialWillEnd(
        buildSub({
          discounts: [
            { coupon: { percent_off: 30, duration: 'repeating' }, end: fin },
            { coupon: { percent_off: 10, duration: 'forever' }, end: null },
          ],
        }),
      )
      expect(emailService.sendPlanRenewalReminderEmail).toHaveBeenCalledTimes(1)
      expect(emailService.sendPlanRenewalReminderEmail.mock.calls[0][1].basicOffer).toBeUndefined()
      mockBasico.mockResolvedValue(null)
    })

    it('Básico: Premium, anual o sin Básico publicado → el aviso de siempre, sin bloque', async () => {
      mockBasico.mockResolvedValue({ priceWithTax: '578.84', priceWithoutTax: '499.00' })
      givenFeature('PLAN_PREMIUM', 'Avoqado Premium')
      await trialWillEnd(buildSub())
      givenFeature('PLAN_PRO', 'Avoqado Pro')
      await trialWillEnd(buildSub({ items: { data: [{ price: { recurring: { interval: 'year' } } }] } }))
      mockBasico.mockResolvedValue(null)
      givenFeature('PLAN_PRO', 'Avoqado Pro')
      await trialWillEnd(buildSub())

      expect(emailService.sendPlanRenewalReminderEmail).toHaveBeenCalledTimes(3)
      for (const [, data] of emailService.sendPlanRenewalReminderEmail.mock.calls) expect(data.basicOffer).toBeUndefined()
    })

    it('PLAN_PREMIUM y plan anual: nombre y periodo del correo', async () => {
      givenFeature('PLAN_PREMIUM', 'Avoqado Premium')

      await trialWillEnd(buildSub({ items: { data: [{ price: { recurring: { interval: 'year' } } }] } }))

      expect(emailService.sendPlanRenewalReminderEmail).toHaveBeenCalledWith(
        'negocio@test.com',
        expect.objectContaining({ planName: 'Premium', interval: 'annual', isTrialEnd: true }),
      )
      expect(createNotification.mock.calls[0][0].message).toContain('Avoqado Premium')
    })

    it('la zona del negocio viaja al correo; una zona vacía cae a Ciudad de México (nunca revienta toLocaleDateString)', async () => {
      givenFeature('PLAN_PRO', 'Avoqado Pro', { timezone: 'America/Tijuana' })
      await trialWillEnd(buildSub())
      expect(emailService.sendPlanRenewalReminderEmail.mock.calls[0][1].timeZone).toBe('America/Tijuana')

      emailService.sendPlanRenewalReminderEmail.mockClear()
      createNotification.mockClear()
      givenFeature('PLAN_PRO', 'Avoqado Pro', { timezone: '' })
      await trialWillEnd(buildSub())
      expect(emailService.sendPlanRenewalReminderEmail.mock.calls[0][1].timeZone).toBe('America/Mexico_City')
      expect(createNotification.mock.calls[0][0].message).toContain('20 de octubre de 2026')
    })

    it('M8: una zona que no es IANA («GMT-6») cae a Ciudad de México: salen el correo y el aviso en la app', async () => {
      givenFeature('PLAN_PRO', 'Avoqado Pro', { timezone: 'GMT-6' })

      await trialWillEnd(buildSub())

      expect(emailService.sendPlanRenewalReminderEmail).toHaveBeenCalledTimes(1)
      expect(emailService.sendPlanRenewalReminderEmail.mock.calls[0][1].timeZone).toBe('America/Mexico_City')
      expect(createNotification).toHaveBeenCalledTimes(2)
      expect(createNotification.mock.calls[0][0].message).toContain('20 de octubre de 2026')
    })

    it('el aviso en la app sólo va a OWNER/ADMIN ACTIVOS: a quien se dio de baja no se le avisa', async () => {
      givenFeature('PLAN_PRO', 'Avoqado Pro')

      await trialWillEnd(buildSub())

      expect(prisma.staffVenue.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ venueId: 'venue_1', active: true }) }),
      )
    })

    it('un cobro de $0 (cupón del 100 %) es un monto válido: se avisa', async () => {
      givenFeature('PLAN_PRO', 'Avoqado Pro')
      montoDelSiguienteCobro.mockResolvedValue(0)

      await trialWillEnd(buildSub())

      expect(emailService.sendPlanRenewalReminderEmail).toHaveBeenCalledWith(
        'negocio@test.com',
        expect.objectContaining({ amountCents: 0, isTrialEnd: true }),
      )
    })

    it('monto desconocido (null): ningún correo, y el aviso en la app va SIN monto', async () => {
      givenFeature('PLAN_PRO', 'Avoqado Pro')
      montoDelSiguienteCobro.mockResolvedValue(null)

      await trialWillEnd(buildSub())

      expect(emailService.sendPlanRenewalReminderEmail).not.toHaveBeenCalled()
      expect(emailService.sendTrialEndingEmail).not.toHaveBeenCalled()
      expect(createNotification).toHaveBeenCalledTimes(2)
      const call = createNotification.mock.calls[0][0]
      expect(call.message).toBe(
        'Tu prueba de Avoqado Pro termina el 20 de octubre de 2026. Ese día se cobrará a tu tarjeta; cancela antes desde Facturación si no quieres continuar.',
      )
      expect(call.message).not.toMatch(/\$/)
      expect(call.channels).toEqual(['IN_APP'])
    })

    it.each([
      ['cancel_at_period_end', { cancel_at_period_end: true }],
      ['cancel_at igual a trial_end', { cancel_at: TRIAL_END_S }],
      ['cancel_at antes de trial_end', { cancel_at: TRIAL_END_S - 3600 }],
      ['cobranza en pausa hasta después de trial_end', { pause_collection: { behavior: 'void', resumes_at: TRIAL_END_S + 86400 } }],
      ['cobranza en pausa sin fecha de regreso', { pause_collection: { behavior: 'void', resumes_at: null } }],
    ])('%s: no habrá cobro, así que ni correo ni aviso que hable de uno', async (_nombre, over) => {
      givenFeature('PLAN_PRO', 'Avoqado Pro')

      await trialWillEnd(buildSub(over))

      expect(emailService.sendPlanRenewalReminderEmail).not.toHaveBeenCalled()
      expect(emailService.sendTrialEndingEmail).not.toHaveBeenCalled()
      expect(createNotification).not.toHaveBeenCalled()
      expect(montoDelSiguienteCobro).not.toHaveBeenCalled()
    })

    it('sin OWNER/ADMIN en la lista el correo del plan sale igual (el destinatario es el del negocio); sólo faltan los avisos en la app', async () => {
      givenFeature('PLAN_PRO', 'Avoqado Pro')
      ;(prisma.staffVenue.findMany as jest.Mock).mockResolvedValue([])

      await trialWillEnd(buildSub())

      expect(createNotification).not.toHaveBeenCalled()
      expect(emailService.sendPlanRenewalReminderEmail).toHaveBeenCalledTimes(1)
      expect(emailService.sendPlanRenewalReminderEmail).toHaveBeenCalledWith(
        'negocio@test.com',
        expect.objectContaining({ amountCents: 115884, isTrialEnd: true }),
      )
    })

    it('sin destinatario resuelto (el negocio no tiene correo ni dueño) no hay correo, pero los avisos en la app salen', async () => {
      givenFeature('PLAN_PRO', 'Avoqado Pro')
      ;(prisma.venue.findUnique as jest.Mock).mockResolvedValue({
        name: 'Test Venue',
        email: null,
        language: 'es',
        organization: null,
        staff: [],
      })

      await trialWillEnd(buildSub())

      expect(emailService.sendPlanRenewalReminderEmail).not.toHaveBeenCalled()
      expect(createNotification).toHaveBeenCalledTimes(2)
    })

    it.each([
      ['ya pasó (una hora antes de «ahora»)', TRIAL_END_S + 3600],
      ['termina justo «ahora»', TRIAL_END_S],
    ])('un evento tardío o repetido (la prueba %s): el cobro ya ocurrió, así que ni correo ni aviso', async (_nombre, ahoraS) => {
      givenFeature('PLAN_PRO', 'Avoqado Pro')
      nowSpy.mockReturnValue(ahoraS * 1000)

      await trialWillEnd(buildSub())

      expect(emailService.sendPlanRenewalReminderEmail).not.toHaveBeenCalled()
      expect(emailService.sendTrialEndingEmail).not.toHaveBeenCalled()
      expect(createNotification).not.toHaveBeenCalled()
      expect(montoDelSiguienteCobro).not.toHaveBeenCalled()
    })

    it('si createNotification rechaza, el correo del plan sale igual y el webhook no revienta', async () => {
      givenFeature('PLAN_PRO', 'Avoqado Pro')
      createNotification.mockRejectedValue(new Error('db caída'))

      await expect(trialWillEnd(buildSub())).resolves.toBeUndefined()

      expect(createNotification).toHaveBeenCalledTimes(2)
      expect(emailService.sendPlanRenewalReminderEmail).toHaveBeenCalledTimes(1)
    })

    it('si el envío del correo rechaza, el webhook no revienta', async () => {
      givenFeature('PLAN_PRO', 'Avoqado Pro')
      emailService.sendPlanRenewalReminderEmail.mockRejectedValue(new Error('SMTP caído'))

      await expect(trialWillEnd(buildSub())).resolves.toBeUndefined()

      expect(createNotification).toHaveBeenCalledTimes(2)
    })

    it('si montoDelSiguienteCobro lanza, el webhook no revienta', async () => {
      givenFeature('PLAN_PRO', 'Avoqado Pro')
      montoDelSiguienteCobro.mockRejectedValue(new Error('Stripe caído'))

      await expect(trialWillEnd(buildSub())).resolves.toBeUndefined()

      expect(emailService.sendPlanRenewalReminderEmail).not.toHaveBeenCalled()
    })

    // 🔴 Codex r1 (17-oct): Stripe entrega eventos tarde y fuera de orden; la foto del evento puede ser anterior a cancelar.
    it('evento anterior a cancelar, primera entrega posterior: la suscripción VIGENTE ya no cobrará, así que nada sale', async () => {
      givenFeature('PLAN_PRO', 'Avoqado Pro')

      await trialWillEnd(buildSub(), buildSub({ cancel_at_period_end: true }))

      expect(retrieve).toHaveBeenCalledWith('sub_plan_trial')
      expect(createNotification).not.toHaveBeenCalled()
      expect(emailService.sendPlanRenewalReminderEmail).not.toHaveBeenCalled()
      expect(emailService.sendTrialEndingEmail).not.toHaveBeenCalled()
      expect(montoDelSiguienteCobro).not.toHaveBeenCalled()
    })

    it.each([
      ['cancelada', { status: 'canceled' }],
      ['ya activa (la prueba terminó antes)', { status: 'active' }],
    ])('la suscripción vigente está %s: ya no es fin de prueba, ni aviso ni correo', async (_nombre, over) => {
      givenFeature('PLAN_PRO', 'Avoqado Pro')

      await trialWillEnd(buildSub(), buildSub(over))

      expect(createNotification).not.toHaveBeenCalled()
      expect(emailService.sendPlanRenewalReminderEmail).not.toHaveBeenCalled()
      expect(montoDelSiguienteCobro).not.toHaveBeenCalled()
    })

    it('la fecha del aviso y del correo es el trial_end VIGENTE (prueba extendida), no el del evento', async () => {
      givenFeature('PLAN_PRO', 'Avoqado Pro')
      const extendido = TRIAL_END_S + 2 * 86400

      await trialWillEnd(buildSub(), buildSub({ trial_end: extendido }))

      expect(emailService.sendPlanRenewalReminderEmail).toHaveBeenCalledWith(
        'negocio@test.com',
        expect.objectContaining({ renewalDate: new Date(extendido * 1000), isTrialEnd: true }),
      )
      expect(createNotification.mock.calls[0][0].message).toContain('22 de octubre de 2026')
    })

    it('si no se puede consultar la suscripción vigente: nada sale y el evento queda FAILED para que el cron lo reproduzca', async () => {
      givenFeature('PLAN_PRO', 'Avoqado Pro')
      retrieve.mockRejectedValue(new Error('Stripe caído'))

      await expect(
        handleStripeWebhookEvent({
          id: 'evt_trial_plan',
          object: 'event',
          type: 'customer.subscription.trial_will_end',
          data: { object: buildSub() },
        } as unknown as Stripe.Event),
      ).rejects.toThrow('Stripe caído')

      expect(createNotification).not.toHaveBeenCalled()
      expect(emailService.sendPlanRenewalReminderEmail).not.toHaveBeenCalled()
      expect(montoDelSiguienteCobro).not.toHaveBeenCalled()
      expect(prisma.webhookEvent.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'webhook_default_id' },
          data: expect.objectContaining({ status: 'FAILED', retryCount: { increment: 1 } }),
        }),
      )
    })

    // hz:e67a0fbc:D1: antes el correo del negocio recibía «Tu prueba gratuita termina» una vez por cada OWNER/ADMIN. Ahora nunca
    // dos veces al mismo buzón; lo demás como hoy (cada persona su aviso con su correo personal, y sus preferencias).
    it('🔴 función suelta: el correo del negocio sale UNA vez aunque haya varios OWNER/ADMIN', async () => {
      givenFeature('ANALYTICS', 'Analytics')

      await trialWillEnd(buildSub())

      expect(retrieve).not.toHaveBeenCalled()
      expect(montoDelSiguienteCobro).not.toHaveBeenCalled()
      expect(emailService.sendPlanRenewalReminderEmail).not.toHaveBeenCalled()
      expect(emailService.sendTrialEndingEmail).toHaveBeenCalledTimes(1)
      expect(emailService.sendTrialEndingEmail).toHaveBeenCalledWith(
        'negocio@test.com',
        expect.objectContaining({ venueName: 'Test Venue', featureName: 'Analytics', trialEndDate: new Date(TRIAL_END_S * 1000) }),
      )
      expect(createNotification).toHaveBeenCalledTimes(2)
      const call = createNotification.mock.calls[0][0]
      expect(call.message).toContain('Actualiza tu método de pago')
      expect(call.channels).toEqual(['IN_APP', 'EMAIL']) // cada persona sigue recibiendo su aviso por correo, como hoy
    })

    it('si el primer envío al negocio falla, la siguiente persona lo reintenta (como hoy)', async () => {
      givenFeature('ANALYTICS', 'Analytics')
      emailService.sendTrialEndingEmail.mockResolvedValueOnce(false).mockResolvedValueOnce(true)

      await trialWillEnd(buildSub())

      expect(emailService.sendTrialEndingEmail).toHaveBeenCalledTimes(2)
      expect(emailService.sendTrialEndingEmail.mock.calls.map((c: unknown[]) => c[0])).toEqual(['negocio@test.com', 'negocio@test.com'])
    })

    it('sin correo del negocio, cada OWNER/ADMIN recibe el suyo en su buzón (como hoy)', async () => {
      givenFeature('ANALYTICS', 'Analytics')
      ;(prisma.venue.findUnique as jest.Mock).mockResolvedValue({
        name: 'Test Venue',
        email: null,
        language: 'es',
        organization: { email: null },
        staff: [],
      })

      await trialWillEnd(buildSub())

      const buzones = emailService.sendTrialEndingEmail.mock.calls.map((c: unknown[]) => c[0])
      expect(buzones).toHaveLength(2)
      expect(new Set(buzones).size).toBe(2)
    })

    // Codex r3 #1: si todos los OWNER/ADMIN se dieron de baja, el negocio igual recibe su correo (antes le llegaba por esas fichas).
    it('sin OWNER/ADMIN activos: no hay campana, pero el correo del negocio sale una vez', async () => {
      givenFeature('ANALYTICS', 'Analytics')
      ;(prisma.staffVenue.findMany as jest.Mock).mockResolvedValue([])

      await trialWillEnd(buildSub())

      expect(createNotification).not.toHaveBeenCalled()
      expect(emailService.sendTrialEndingEmail).toHaveBeenCalledTimes(1)
      expect(emailService.sendTrialEndingEmail).toHaveBeenCalledWith(
        'negocio@test.com',
        expect.objectContaining({ featureName: 'Analytics', billingPortalUrl: expect.stringContaining('/settings/billing/subscriptions') }),
      )
    })

    it('el aviso sólo busca a OWNER/ADMIN activos con la cuenta activa', async () => {
      givenFeature('ANALYTICS', 'Analytics')

      await trialWillEnd(buildSub())

      expect(prisma.staffVenue.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ venueId: 'venue_1', active: true, staff: { active: true } }),
        }),
      )
    })

    // hz:025bca09:D1: el aviso del PANEL le llega a cada OWNER/ADMIN por su puesto, tenga o no las casillas de facturación. No lleva
    // la sesión del portal de Stripe (con ella se pone la tarjeta sin pasar por los permisos): lleva a «Plan y facturación», que sí
    // los pide. El correo, igual.
    it('🔴 función suelta: ni el aviso del panel ni el correo llevan la sesión del portal de Stripe; el correo, a «Plan y facturación»', async () => {
      givenFeature('ANALYTICS', 'Analytics')
      ;(prisma.venue.findUnique as jest.Mock).mockResolvedValue({
        name: 'Test Venue',
        email: 'negocio@test.com',
        language: 'es',
        organization: null,
        staff: [],
        slug: 'test-venue',
        stripeCustomerId: 'cus_123',
      })

      await trialWillEnd(buildSub())

      const panel = '/venues/test-venue/settings/billing/subscriptions'
      expect(createNotification).toHaveBeenCalledTimes(2)
      for (const [aviso] of createNotification.mock.calls) {
        expect(JSON.stringify(aviso)).not.toContain('billing.stripe.com')
        // Sin botón, como antes (Codex r3 #2: un ADMIN que sólo administra tarjetas vería «Acceso denegado» en «Plan»).
        expect(aviso.actionUrl).toBeUndefined()
        expect(aviso.metadata.billingPortalUrl).toContain(panel)
      }
      // El correo también (la sesión del portal caduca a los 5 minutos si no se abre).
      expect(emailService.sendTrialEndingEmail).toHaveBeenCalledWith(
        'negocio@test.com',
        expect.objectContaining({ billingPortalUrl: expect.stringContaining(panel) }),
      )
      expect(JSON.stringify(emailService.sendTrialEndingEmail.mock.calls)).not.toContain('billing.stripe.com')
    })
  })

  // Regression: prod incident 2026-06-04 — payment_intent.succeeded crashed the whole
  // webhook with `Foreign key constraint violated: WebhookEvent_venueId_fkey` because the
  // venueId enrichment wrote an untrusted metadata.venueId (pointing to a non-existent
  // venue) BEFORE the event switch, and the controller returns 200 to Stripe (no retry).
  describe('🔔 TEST 6c: Plan Básico — «Tu prueba terminó» al borrarse la suscripción', () => {
    const emailService = jest.requireMock('@/services/email.service').default as { sendPlanEndedEmail: jest.Mock }
    const FIN_S = Date.UTC(2026, 11, 17, 18, 0, 0) / 1000
    const borrada = (over: Record<string, unknown> = {}) =>
      ({
        id: 'sub_basico',
        object: 'subscription',
        status: 'canceled',
        trial_end: FIN_S,
        ended_at: FIN_S,
        cancel_at_period_end: true,
        cancel_at: FIN_S,
        cancellation_details: { reason: 'cancellation_requested' },
        // Sin `basicPlanChosen`: «Prefiero el Básico» desde «Tu plan» también cuenta (Codex r10 #3).
        metadata: {},
        items: { data: [{ price: { recurring: { interval: 'month' } } }] },
        ...over,
      }) as unknown as Stripe.Subscription
    let sello: Date | null

    beforeEach(() => {
      sello = null
      // R19: el registro durable de «ya salió» (ActivityLog PLAN_ENDED_NOTICE_SENT), compartido entre llamadas.
      const avisos: Array<{ entityId: string }> = []
      const { activityLog } = prisma as unknown as { activityLog: { findFirst: jest.Mock; create: jest.Mock } }
      activityLog.findFirst.mockImplementation(
        async (a: { where: { entityId: string } }) => avisos.find(r => r.entityId === a.where.entityId) ?? null,
      )
      activityLog.create.mockImplementation(async (a: { data: { entityId: string } }) => (avisos.push(a.data), a.data))
      // Cada prueba arranca sin preferencias: una implementación por tipo no se filtra a la siguiente.
      const prefs = (prisma as unknown as { notificationPreference: { findUnique: jest.Mock } }).notificationPreference
      prefs.findUnique.mockReset().mockResolvedValue(null)
      mockBasico.mockResolvedValue({ priceWithTax: '578.84', priceWithoutTax: '499.00' })
      ;(prisma.venueFeature as unknown as { findMany: jest.Mock }).findMany.mockResolvedValue([
        { venueId: 'venue_1', feature: { code: 'PLAN_PRO' } },
      ])
      ;(prisma.venueFeature.findFirst as jest.Mock).mockImplementation(async () => ({
        id: 'vf_1',
        venueId: 'venue_1',
        renewalReminderSentAt: sello,
        feature: { code: 'PLAN_PRO' },
        venue: { slug: 'test-venue', status: 'ACTIVE' },
      }))
      // El sello se aparta antes de mandar y se suelta (vuelve al valor anterior) si el envío falla.
      ;(prisma.venueFeature.updateMany as jest.Mock).mockImplementation(async (args: { data: { renewalReminderSentAt?: Date | null } }) => {
        if ('renewalReminderSentAt' in args.data) sello = args.data.renewalReminderSentAt ?? null
        return { count: 1 }
      })
      ;(prisma.venue.findUnique as jest.Mock).mockResolvedValue({
        name: 'Test Venue',
        email: 'negocio@test.com',
        language: 'es',
        organization: null,
        staff: [{ role: 'OWNER', staff: { id: 'staff_owner', email: 'o@test.com', firstName: 'A', lastName: 'B' } }],
      })
      emailService.sendPlanEndedEmail.mockResolvedValue(true)
    })

    it('🔴 la prueba terminó sin cobro → un solo correo aunque el evento se repita', async () => {
      await handleSubscriptionDeleted(borrada())
      await handleSubscriptionDeleted(borrada())

      expect(emailService.sendPlanEndedEmail).toHaveBeenCalledTimes(1)
      expect(emailService.sendPlanEndedEmail).toHaveBeenCalledWith(
        'negocio@test.com',
        expect.objectContaining({
          kind: 'TRIAL',
          basicPlanPriceWithoutTaxCents: 49900,
          billingUrl: expect.stringContaining('/venues/test-venue/settings/billing/subscriptions'),
          idempotencyKey: 'plan-termino:sub_basico',
          unsubscribe: expect.objectContaining({ url: expect.stringContaining('/api/v1/public/unsubscribe?token=') }),
        }),
      )
      expect(sello!.getTime()).toBeGreaterThanOrEqual(FIN_S * 1000)
    })

    it('un Pro pagado que terminó al fin de su periodo → «Tu Pro terminó»', async () => {
      const finPeriodo = FIN_S + 30 * 86400
      await handleSubscriptionDeleted(borrada({ ended_at: finPeriodo, cancel_at: finPeriodo, current_period_end: finPeriodo }))
      expect(emailService.sendPlanEndedEmail).toHaveBeenCalledWith('negocio@test.com', expect.objectContaining({ kind: 'PRO' }))
    })

    it.each([
      ['cancelada de golpe (sin cancelación programada)', { cancel_at_period_end: false, cancel_at: null }],
      ['cancelada por falta de pago', { cancellation_details: { reason: 'payment_failed' } }],
      ['terminó a media prueba, no en su fin', { ended_at: FIN_S - 5 * 86400, cancel_at: null }],
    ])('%s → sin aviso', async (_c, over) => {
      await handleSubscriptionDeleted(borrada(over))
      expect(emailService.sendPlanEndedEmail).not.toHaveBeenCalled()
    })

    it('🔴 revisión #1: un Pro pagado que pasó por una prueba (fila [IN_APP] creada sola para SUBSCRIPTION_TRIAL_ENDING) SÍ recibe «Tu Pro terminó»', async () => {
      ;(prisma as unknown as { notificationPreference: { findUnique: jest.Mock } }).notificationPreference.findUnique.mockImplementation(
        async (args: { where: { staffId_venueId_type: { type: string } } }) =>
          args.where.staffId_venueId_type.type === 'SUBSCRIPTION_TRIAL_ENDING' ? { enabled: true, channels: ['IN_APP'] } : null,
      )
      const finPeriodo = FIN_S + 30 * 86400
      await handleSubscriptionDeleted(borrada({ ended_at: finPeriodo, cancel_at: finPeriodo, current_period_end: finPeriodo }))
      expect(emailService.sendPlanEndedEmail).toHaveBeenCalledWith('negocio@test.com', expect.objectContaining({ kind: 'PRO' }))
    })

    it('el dueño apagó estos avisos → no sale (y no se reintenta)', async () => {
      // Apagado en el tipo PROPIO de estos avisos; la misma fila en cualquier otro tipo no contaría.
      const prefs = (prisma as unknown as { notificationPreference: { findUnique: jest.Mock } }).notificationPreference
      prefs.findUnique.mockImplementation(async (args: { where: { staffId_venueId_type: { type: string } } }) =>
        args.where.staffId_venueId_type.type === 'SUBSCRIPTION_CANCELLED' ? { enabled: true, channels: ['IN_APP'] } : null,
      )
      await handleSubscriptionDeleted(borrada())
      expect(emailService.sendPlanEndedEmail).not.toHaveBeenCalled()
      expect(sello).not.toBeNull()
      expect(prefs.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { staffId_venueId_type: { staffId: 'staff_owner', venueId: 'venue_1', type: 'SUBSCRIPTION_CANCELLED' } },
        }),
      )
    })

    it('el correo falla → el webhook no truena y no se sella (el job lo reintenta)', async () => {
      emailService.sendPlanEndedEmail.mockRejectedValueOnce(new Error('resend'))
      await expect(handleSubscriptionDeleted(borrada())).resolves.toBeUndefined()
      expect(sello).toBeNull()
    })

    it('🔴 otro plan ya cubre al negocio (p. ej. una compra que reemplazó esta suscripción) → no dice «quedaste en Gratis»', async () => {
      const { hybridContract } = prisma as unknown as { hybridContract: { count: jest.Mock } }
      hybridContract.count.mockResolvedValueOnce(1)
      await handleSubscriptionDeleted(borrada())
      expect(emailService.sendPlanEndedEmail).not.toHaveBeenCalled()
      expect(hybridContract.count).toHaveBeenCalledWith({
        where: {
          venueId: 'venue_1',
          endedAt: null,
          OR: [{ planTier: { not: null } }, { publication: { definition: { path: ['basicPlan'], equals: true } } }],
        },
      })
    })

    it('regresión: la fila se desactiva igual que siempre', async () => {
      await handleSubscriptionDeleted(borrada())
      expect(prisma.venueFeature.updateMany).toHaveBeenCalledWith({
        where: { stripeSubscriptionId: 'sub_basico' },
        data: { active: false },
      })
    })
  })

  describe('🛡️ TEST 7: venueId enrichment must never block event processing (FK guard)', () => {
    const buildPaymentIntentEvent = (venueId: string): Stripe.Event =>
      ({
        id: 'evt_pi_fkguard',
        object: 'event',
        type: 'payment_intent.succeeded',
        created: Date.now() / 1000,
        livemode: false,
        pending_webhooks: 0,
        request: null,
        api_version: '2023-10-16',
        data: {
          object: {
            id: 'pi_fkguard_123',
            object: 'payment_intent',
            // type !== 'chatbot_tokens' → handlePaymentIntentSucceeded is a no-op
            metadata: { venueId, type: 'reservation_deposit' },
          } as any,
        },
      }) as Stripe.Event

    it('should NOT crash and should skip enrichment when metadata.venueId does not exist', async () => {
      ;(prisma.webhookEvent.create as jest.Mock).mockResolvedValueOnce({ id: 'webhook_pi_1' })
      // Venue does not exist (deleted / foreign-environment id)
      ;(prisma.venue.findUnique as jest.Mock).mockResolvedValueOnce(null)
      ;(prisma.webhookEvent.update as jest.Mock).mockResolvedValue({})

      // Must NOT throw (previously threw the FK violation and lost the event)
      await expect(handleStripeWebhookEvent(buildPaymentIntentEvent('venue_deleted_999'))).resolves.not.toThrow()

      // Validated the venue before touching the FK column
      expect(prisma.venue.findUnique).toHaveBeenCalledWith({
        where: { id: 'venue_deleted_999' },
        select: { id: true },
      })

      // Enrichment update with the bad venueId must NOT happen
      expect(prisma.webhookEvent.update).not.toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ venueId: 'venue_deleted_999' }) }),
      )

      // Event still reaches the SUCCESS update (processing was not blocked)
      expect(prisma.webhookEvent.update).toHaveBeenCalledWith({
        where: { id: 'webhook_pi_1' },
        data: expect.objectContaining({ status: 'SUCCESS' }),
      })
    })

    it('should still enrich the webhook event when metadata.venueId exists (regression)', async () => {
      ;(prisma.webhookEvent.create as jest.Mock).mockResolvedValueOnce({ id: 'webhook_pi_2' })
      ;(prisma.venue.findUnique as jest.Mock).mockResolvedValueOnce({ id: 'venue_real_1' })
      ;(prisma.webhookEvent.update as jest.Mock).mockResolvedValue({})

      await expect(handleStripeWebhookEvent(buildPaymentIntentEvent('venue_real_1'))).resolves.not.toThrow()

      expect(prisma.webhookEvent.update).toHaveBeenCalledWith({
        where: { id: 'webhook_pi_2' },
        data: { venueId: 'venue_real_1' },
      })
    })

    it('should keep enrichment non-fatal if the existence check throws', async () => {
      ;(prisma.webhookEvent.create as jest.Mock).mockResolvedValueOnce({ id: 'webhook_pi_3' })
      // A transient DB error during the venue lookup must not bring down the webhook
      ;(prisma.venue.findUnique as jest.Mock).mockRejectedValueOnce(new Error('connection reset'))
      ;(prisma.webhookEvent.update as jest.Mock).mockResolvedValue({})

      await expect(handleStripeWebhookEvent(buildPaymentIntentEvent('venue_real_1'))).resolves.not.toThrow()

      // Event still processed to SUCCESS despite the enrichment failure
      expect(prisma.webhookEvent.update).toHaveBeenCalledWith({
        where: { id: 'webhook_pi_3' },
        data: expect.objectContaining({ status: 'SUCCESS' }),
      })
    })
  })
})
