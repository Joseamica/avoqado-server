/**
 * Comprehensive Stripe Service Tests
 *
 * Tests ALL Stripe service functions with error scenarios:
 * 1. Customer creation (getOrCreateStripeCustomer)
 * 2. Subscription management (create, cancel, convert)
 * 3. Payment methods (update, attach)
 * 4. Invoices (list, PDF download)
 * 5. Feature syncing to Stripe
 * 6. Error handling & retries
 */

import prisma from '@/utils/prismaClient'
import * as stripeService from '@/services/stripe.service'
import { Feature } from '@prisma/client'
import * as retryUtils from '@/utils/retry'

// Mock dependencies
// Estas pruebas cubren la compra con la venta suelta ABIERTA.
jest.mock('@/services/access/ventaSuelta', () => ({ ventaSueltaAbierta: () => true }))
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    venue: {
      findUnique: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    feature: {
      findMany: jest.fn(),
      update: jest.fn(),
    },
    venueFeature: {
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
      upsert: jest.fn(),
    },
    // La compra de una suelta va dentro de una transacción con candado (Codex, 21-sep, ronda 4).
    // Función pelona, no jest.fn: sobrevive a los reset de mocks.
    $queryRaw: () => Promise.resolve([{ tomado: true }]),
    $executeRaw: () => Promise.resolve(0),
    $transaction: (fn: (tx: unknown) => unknown) => fn(jest.requireMock('@/utils/prismaClient').default),
  },
}))

jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}))

// Mock Stripe SDK - define everything inline in factory to avoid hoisting issues
jest.mock('stripe', () => {
  const mockInstance = {
    customers: {
      create: jest.fn(),
      update: jest.fn(),
      del: jest.fn(),
    },
    products: {
      create: jest.fn(),
      update: jest.fn(),
    },
    prices: {
      create: jest.fn(),
    },
    subscriptions: {
      create: jest.fn(),
      cancel: jest.fn(),
      update: jest.fn(),
      retrieve: jest.fn(),
    },
    paymentMethods: {
      attach: jest.fn(),
    },
    invoices: {
      list: jest.fn(),
      retrieve: jest.fn(),
    },
    setupIntents: {
      create: jest.fn(),
    },
    billingPortal: {
      sessions: {
        create: jest.fn(),
      },
    },
  }

  return jest.fn().mockImplementation(() => mockInstance)
})

// Get the mock instance from the mocked Stripe constructor
const Stripe = require('stripe')
const mockStripeInstance = new Stripe()

// Mock retry utility
jest.mock('@/utils/retry', () => ({
  retry: jest.fn(async fn => await fn()),
  shouldRetryStripeError: jest.fn(),
}))

describe('Stripe Service - Comprehensive Tests', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    // Mock retry to just execute the function (no delays in tests)
    ;(retryUtils.retry as jest.Mock).mockImplementation(async fn => await fn())
  })

  describe('🔑 TEST 1: Customer Creation & Management', () => {
    describe('getOrCreateStripeCustomer()', () => {
      it('should create new Stripe customer when venue has none', async () => {
        const mockVenueId = 'venue_123'
        const mockEmail = 'test@example.com'
        const mockName = 'Test User'

        // Mock: Venue without Stripe customer
        ;(prisma.venue.findUnique as jest.Mock).mockResolvedValueOnce({
          id: mockVenueId,
          stripeCustomerId: null,
        })

        // Mock: Stripe customer creation
        mockStripeInstance.customers.create.mockResolvedValueOnce({
          id: 'cus_new_123',
          email: mockEmail,
          name: mockName,
        })

        // Mock: race-safe claim of the customer id succeeds (this caller wins)
        ;(prisma.venue.updateMany as jest.Mock).mockResolvedValueOnce({ count: 1 })

        const result = await stripeService.getOrCreateStripeCustomer(mockVenueId, mockEmail, mockName)

        expect(result).toBe('cus_new_123')
        expect(mockStripeInstance.customers.create).toHaveBeenCalledWith({
          email: mockEmail,
          name: mockName,
          description: undefined,
          metadata: {
            venueId: mockVenueId,
          },
        })
        expect(prisma.venue.updateMany).toHaveBeenCalledWith({
          where: { id: mockVenueId, stripeCustomerId: null },
          data: { stripeCustomerId: 'cus_new_123' },
        })
      })

      it('should reuse the winning customer when it loses the create race (concurrent calls)', async () => {
        const mockVenueId = 'venue_race'
        // Venue starts without a customer
        ;(prisma.venue.findUnique as jest.Mock).mockResolvedValueOnce({ id: mockVenueId, stripeCustomerId: null })
        // This call creates a (soon-to-be-discarded) duplicate
        mockStripeInstance.customers.create.mockResolvedValueOnce({ id: 'cus_duplicate' })
        // Atomic claim loses — another concurrent call already set the column
        ;(prisma.venue.updateMany as jest.Mock).mockResolvedValueOnce({ count: 0 })
        // Re-read returns the winner
        ;(prisma.venue.findUnique as jest.Mock).mockResolvedValueOnce({ stripeCustomerId: 'cus_winner' })
        mockStripeInstance.customers.del.mockResolvedValueOnce({ id: 'cus_duplicate', deleted: true })

        const result = await stripeService.getOrCreateStripeCustomer(mockVenueId, 'test@example.com', 'Test User')

        // Must return the WINNER, not our duplicate — otherwise a payment method attached to
        // the winner's SetupIntent won't match and the subscription silently fails.
        expect(result).toBe('cus_winner')
        expect(mockStripeInstance.customers.del).toHaveBeenCalledWith('cus_duplicate')
      })

      it.each([
        [
          'se pudo borrar el duplicado',
          () => mockStripeInstance.customers.del.mockResolvedValueOnce({ id: 'cus_huerfano', deleted: true }),
        ],
        ['no se pudo borrar el duplicado', () => mockStripeInstance.customers.del.mockRejectedValueOnce(new Error('socket hang up'))],
      ])('🔴 si el negocio desapareció mientras se creaba el cliente (%s): 404, nunca devuelve el cliente huérfano', async (_n, del) => {
        // R0 ronda 4 (Codex): el borrado del negocio gana el candado de la fila; el reclamo no encuentra
        // nada y la relectura tampoco. Devolver el cliente recién creado dejaba al llamador creando un
        // SetupIntent o una suscripción para un negocio que ya no existe.
        ;(prisma.venue.findUnique as jest.Mock).mockResolvedValueOnce({ id: 'venue_borrado', stripeCustomerId: null })
        mockStripeInstance.customers.create.mockResolvedValueOnce({ id: 'cus_huerfano' })
        ;(prisma.venue.updateMany as jest.Mock).mockResolvedValueOnce({ count: 0 })
        ;(prisma.venue.findUnique as jest.Mock).mockResolvedValueOnce(null)
        del()

        await expect(stripeService.getOrCreateStripeCustomer('venue_borrado', 'test@example.com', 'Test User')).rejects.toMatchObject({
          statusCode: 404,
          code: 'VENUE_NOT_FOUND',
        })
        expect(mockStripeInstance.customers.del).toHaveBeenCalledWith('cus_huerfano')
      })

      it('should return existing customer ID without creating new one', async () => {
        const mockVenueId = 'venue_existing'
        const existingCustomerId = 'cus_existing_123'

        // Mock: Venue with existing Stripe customer
        ;(prisma.venue.findUnique as jest.Mock).mockResolvedValueOnce({
          id: mockVenueId,
          stripeCustomerId: existingCustomerId,
        })

        const result = await stripeService.getOrCreateStripeCustomer(mockVenueId, 'test@example.com', 'Test User')

        expect(result).toBe(existingCustomerId)
        expect(mockStripeInstance.customers.create).not.toHaveBeenCalled()
        expect(prisma.venue.update).not.toHaveBeenCalled()
      })

      it('should update customer description when venue info provided', async () => {
        const mockVenueId = 'venue_with_customer'
        const existingCustomerId = 'cus_update_123'
        const venueName = 'Test Venue'
        const venueSlug = 'test-venue'

        // Mock: Venue with existing customer
        ;(prisma.venue.findUnique as jest.Mock).mockResolvedValueOnce({
          id: mockVenueId,
          stripeCustomerId: existingCustomerId,
        })

        mockStripeInstance.customers.update.mockResolvedValueOnce({
          id: existingCustomerId,
          description: `Venue: ${venueName} (${venueSlug})`,
        })

        const result = await stripeService.getOrCreateStripeCustomer(mockVenueId, 'test@example.com', 'Test User', venueName, venueSlug)

        expect(result).toBe(existingCustomerId)
        expect(mockStripeInstance.customers.update).toHaveBeenCalledWith(existingCustomerId, {
          description: `Venue: ${venueName} (${venueSlug})`,
          metadata: {
            venueId: mockVenueId,
            venueSlug,
          },
        })
      })

      it('should handle Stripe API errors gracefully', async () => {
        const mockVenueId = 'venue_error'

        ;(prisma.venue.findUnique as jest.Mock).mockResolvedValueOnce({
          id: mockVenueId,
          stripeCustomerId: null,
        })

        // Mock: Stripe API error
        mockStripeInstance.customers.create.mockRejectedValueOnce(new Error('Stripe API unavailable'))

        await expect(stripeService.getOrCreateStripeCustomer(mockVenueId, 'test@example.com', 'Test User')).rejects.toThrow(
          'Stripe API unavailable',
        )

        // Should NOT save incomplete customer
        expect(prisma.venue.update).not.toHaveBeenCalled()
      })
    })
  })

  describe('💳 TEST 2: Subscription Management', () => {
    describe('createTrialSubscriptions()', () => {
      it('should create trial subscriptions for valid features', async () => {
        const mockCustomerId = 'cus_123'
        const mockVenueId = 'venue_123'
        const mockFeatureCodes = ['ANALYTICS', 'POS_INTEGRATION']
        const trialDays = 5

        // Mock: Venue lookup (for metadata)
        ;(prisma.venue.findUnique as jest.Mock).mockResolvedValueOnce({
          id: mockVenueId,
          name: 'Test Venue',
          slug: 'test-venue',
        })

        // Mock: VenueFeature lookup
        ;(prisma.venueFeature.findFirst as jest.Mock).mockResolvedValue(null)

        // Mock: Features with Stripe prices
        ;(prisma.feature.findMany as jest.Mock).mockResolvedValueOnce([
          {
            id: 'feature_analytics',
            code: 'ANALYTICS',
            name: 'Analytics Dashboard',
            stripePriceId: 'price_analytics_123',
            stripeProductId: 'prod_analytics',
            monthlyPrice: 99.99,
          },
          {
            id: 'feature_pos',
            code: 'POS_INTEGRATION',
            name: 'POS Integration',
            stripePriceId: 'price_pos_123',
            stripeProductId: 'prod_pos',
            monthlyPrice: 199.99,
          },
        ])

        // Mock: Stripe subscription creation
        mockStripeInstance.subscriptions.create.mockResolvedValueOnce({
          id: 'sub_analytics_123',
          status: 'trialing',
          trial_end: Math.floor(Date.now() / 1000) + 86400 * trialDays,
        })
        mockStripeInstance.subscriptions.create.mockResolvedValueOnce({
          id: 'sub_pos_123',
          status: 'trialing',
          trial_end: Math.floor(Date.now() / 1000) + 86400 * trialDays,
        })

        // Mock: VenueFeature upsert
        ;(prisma.venueFeature.create as jest.Mock).mockResolvedValue({}) // vínculo nuevo: sin fila previa se CREA (CAS, 21-sep)

        const result = await stripeService.createTrialSubscriptions(mockCustomerId, mockVenueId, mockFeatureCodes, trialDays)

        expect(result).toEqual(['sub_analytics_123', 'sub_pos_123'])
        expect(mockStripeInstance.subscriptions.create).toHaveBeenCalledTimes(2)
        expect(prisma.venueFeature.create).toHaveBeenCalledTimes(2)

        // Verify trial subscription parameters
        expect(mockStripeInstance.subscriptions.create).toHaveBeenCalledWith(
          expect.objectContaining({
            customer: mockCustomerId,
            trial_period_days: trialDays,
            items: [{ price: 'price_analytics_123' }],
            metadata: expect.objectContaining({
              venueId: mockVenueId,
              featureCode: 'ANALYTICS',
            }),
          }),
          // 🔴 Y con llave de idempotencia: sin ella dos compras simultáneas —o el propio retry—
          // creaban dos suscripciones (Codex, 21-sep, #2).
          expect.objectContaining({
            idempotencyKey: expect.stringMatching(/^venue-feature-sub:venue_123:feature_analytics:[0-9a-f-]{36}$/),
          }),
        )
      })

      it('should throw error when no valid features found', async () => {
        ;(prisma.venue.findUnique as jest.Mock).mockResolvedValueOnce({
          id: 'venue_123',
          name: 'Test Venue',
          slug: 'test-venue',
        })
        ;(prisma.feature.findMany as jest.Mock).mockResolvedValueOnce([])

        await expect(stripeService.createTrialSubscriptions('cus_123', 'venue_123', ['INVALID_FEATURE'])).rejects.toThrow(
          'No valid features found to subscribe',
        )
      })

      it('🔴 rechaza un código Premium-por-regla sin catálogo (SHOPIFY_INTEGRATION): 400 y ni la base ni Stripe se tocan', async () => {
        ;(prisma.venue.findUnique as jest.Mock).mockClear()
        ;(prisma.feature.findMany as jest.Mock).mockClear()
        mockStripeInstance.subscriptions.create.mockClear()
        await expect(
          stripeService.createTrialSubscriptions('cus_123', 'venue_123', ['ANALYTICS', 'SHOPIFY_INTEGRATION']),
        ).rejects.toMatchObject({
          statusCode: 400,
          code: 'FEATURE_NO_SE_VENDE_SUELTA',
          message: expect.stringContaining('SHOPIFY_INTEGRATION'),
        })
        expect(prisma.venue.findUnique).not.toHaveBeenCalled()
        expect(prisma.feature.findMany).not.toHaveBeenCalled()
        expect(mockStripeInstance.subscriptions.create).not.toHaveBeenCalled()
      })

      it('should throw error if any subscription fails', async () => {
        const mockCustomerId = 'cus_123'
        const mockVenueId = 'venue_123'

        ;(prisma.venue.findUnique as jest.Mock).mockResolvedValueOnce({
          id: mockVenueId,
          name: 'Test Venue',
          slug: 'test-venue',
        })
        ;(prisma.feature.findMany as jest.Mock).mockResolvedValueOnce([
          {
            id: 'feature_1',
            code: 'FEATURE_1',
            name: 'Feature 1',
            stripePriceId: 'price_1',
            monthlyPrice: 50,
          },
          {
            id: 'feature_2',
            code: 'FEATURE_2',
            name: 'Feature 2',
            stripePriceId: 'price_2',
            monthlyPrice: 100,
          },
        ])

        // First subscription fails, second succeeds
        mockStripeInstance.subscriptions.create.mockRejectedValueOnce(new Error('Payment method required'))
        mockStripeInstance.subscriptions.create.mockResolvedValueOnce({ id: 'sub_2' })
        ;(prisma.venueFeature.create as jest.Mock).mockResolvedValue({}) // vínculo nuevo: sin fila previa se CREA (CAS, 21-sep)

        // Should throw error with details about failed subscription
        await expect(stripeService.createTrialSubscriptions(mockCustomerId, mockVenueId, ['FEATURE_1', 'FEATURE_2'])).rejects.toThrow(
          'Failed to create 1 subscription(s): FEATURE_1: Payment method required',
        )

        // Should still attempt to create all subscriptions
        expect(mockStripeInstance.subscriptions.create).toHaveBeenCalledTimes(2)
        // But only successful ones should create VenueFeature
        expect(prisma.venueFeature.create).toHaveBeenCalledTimes(1)
      })

      it('should set endDate to null for paid subscriptions (trialDays = 0)', async () => {
        const mockCustomerId = 'cus_123'
        const mockVenueId = 'venue_123'

        ;(prisma.venue.findUnique as jest.Mock).mockResolvedValueOnce({
          id: mockVenueId,
          name: 'Test Venue',
          slug: 'test-venue',
        })
        ;(prisma.feature.findMany as jest.Mock).mockResolvedValueOnce([
          {
            id: 'feature_paid',
            code: 'PAID_FEATURE',
            name: 'Paid Feature',
            stripePriceId: 'price_paid',
            monthlyPrice: 99.99,
          },
        ])

        mockStripeInstance.subscriptions.create.mockResolvedValueOnce({
          id: 'sub_paid_123',
          status: 'active',
        })
        ;(prisma.venueFeature.create as jest.Mock).mockResolvedValue({}) // vínculo nuevo: sin fila previa se CREA (CAS, 21-sep)

        await stripeService.createTrialSubscriptions(mockCustomerId, mockVenueId, ['PAID_FEATURE'], 0) // No trial

        // Verify endDate is null for paid subscription
        expect(prisma.venueFeature.create).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({
              endDate: null, // Paid subscription forever
            }),
          }),
        )
      })
    })

    describe('cancelSubscription()', () => {
      it('should cancel Stripe subscription and deactivate VenueFeature', async () => {
        const mockSubId = 'sub_cancel_123'

        mockStripeInstance.subscriptions.cancel.mockResolvedValueOnce({
          id: mockSubId,
          status: 'canceled',
        })
        ;(prisma.venueFeature.updateMany as jest.Mock).mockResolvedValueOnce({ count: 1 })

        await stripeService.cancelSubscription(mockSubId)

        expect(mockStripeInstance.subscriptions.cancel).toHaveBeenCalledWith(mockSubId)
        expect(prisma.venueFeature.updateMany).toHaveBeenCalledWith({
          where: { stripeSubscriptionId: mockSubId },
          data: { active: false },
        })
      })

      it('should handle already canceled subscriptions', async () => {
        const mockSubId = 'sub_already_canceled'

        // Stripe returns error for already canceled subscription
        const stripeError = new Error('No such subscription')
        ;(stripeError as any).type = 'invalid_request_error'
        mockStripeInstance.subscriptions.cancel.mockRejectedValueOnce(stripeError)

        await expect(stripeService.cancelSubscription(mockSubId)).rejects.toThrow('No such subscription')

        // Should NOT update database if Stripe call fails
        expect(prisma.venueFeature.updateMany).not.toHaveBeenCalled()
      })
    })

    describe('convertTrialToPaid()', () => {
      it('should convert trial to paid by setting endDate to null', async () => {
        const mockVenueFeatureId = 'vf_trial_123'

        ;(prisma.venueFeature.findUnique as jest.Mock).mockResolvedValueOnce({
          id: mockVenueFeatureId,
          venueId: 'venue_123',
          featureId: 'feature_123',
          active: true,
          endDate: new Date(Date.now() + 86400000), // Trial ending tomorrow
          feature: { id: 'feature_123', code: 'TEST_FEATURE' },
        })
        ;(prisma.venueFeature.update as jest.Mock).mockResolvedValueOnce({
          id: mockVenueFeatureId,
          endDate: null,
          active: true,
        })

        await stripeService.convertTrialToPaid(mockVenueFeatureId)

        expect(prisma.venueFeature.update).toHaveBeenCalledWith({
          where: { id: mockVenueFeatureId },
          data: {
            endDate: null, // Paid subscription
            active: true,
          },
        })
      })

      it('should throw error if VenueFeature not found', async () => {
        ;(prisma.venueFeature.findUnique as jest.Mock).mockResolvedValueOnce(null)

        await expect(stripeService.convertTrialToPaid('vf_nonexistent')).rejects.toThrow('VenueFeature vf_nonexistent not found')
      })
    })
  })

  describe('💰 TEST 3: Payment Methods', () => {
    describe('updatePaymentMethod()', () => {
      it('should attach payment method and set as default', async () => {
        const mockCustomerId = 'cus_123'
        const mockPaymentMethodId = 'pm_card_visa'

        mockStripeInstance.paymentMethods.attach.mockResolvedValueOnce({
          id: mockPaymentMethodId,
          customer: mockCustomerId,
        })

        mockStripeInstance.customers.update.mockResolvedValueOnce({
          id: mockCustomerId,
          invoice_settings: {
            default_payment_method: mockPaymentMethodId,
          },
        })

        await stripeService.updatePaymentMethod(mockCustomerId, mockPaymentMethodId)

        expect(mockStripeInstance.paymentMethods.attach).toHaveBeenCalledWith(mockPaymentMethodId, { customer: mockCustomerId })
        expect(mockStripeInstance.customers.update).toHaveBeenCalledWith(mockCustomerId, {
          invoice_settings: {
            default_payment_method: mockPaymentMethodId,
          },
        })
      })

      it('should handle already attached payment methods', async () => {
        const mockCustomerId = 'cus_123'
        const mockPaymentMethodId = 'pm_already_attached'

        // Stripe error: payment method already attached
        const stripeError = new Error('The payment method has already been attached to a customer')
        ;(stripeError as any).type = 'invalid_request_error'
        mockStripeInstance.paymentMethods.attach.mockRejectedValueOnce(stripeError)

        await expect(stripeService.updatePaymentMethod(mockCustomerId, mockPaymentMethodId)).rejects.toThrow(
          'The payment method has already been attached to a customer',
        )

        // Should NOT update default if attach fails
        expect(mockStripeInstance.customers.update).not.toHaveBeenCalled()
      })
    })

    describe('createTrialSetupIntent()', () => {
      it('should create setup intent for collecting payment method', async () => {
        const mockCustomerId = 'cus_123'
        const mockClientSecret = 'seti_secret_123'

        mockStripeInstance.setupIntents.create.mockResolvedValueOnce({
          id: 'seti_123',
          client_secret: mockClientSecret,
          customer: mockCustomerId,
        })

        const result = await stripeService.createTrialSetupIntent(mockCustomerId)

        expect(result).toBe(mockClientSecret)
        expect(mockStripeInstance.setupIntents.create).toHaveBeenCalledWith({
          customer: mockCustomerId,
          payment_method_types: ['card'],
        })
      })
    })

    describe('createOnboardingSetupIntent()', () => {
      it('should create setup intent WITHOUT customer for onboarding flow', async () => {
        const mockClientSecret = 'seti_onboarding_secret_456'

        mockStripeInstance.setupIntents.create.mockResolvedValueOnce({
          id: 'seti_onboarding_456',
          client_secret: mockClientSecret,
          // No customer property - this is the key difference
        })

        const result = await stripeService.createOnboardingSetupIntent()

        expect(result).toBe(mockClientSecret)
        expect(mockStripeInstance.setupIntents.create).toHaveBeenCalledWith({
          payment_method_types: ['card'],
          usage: 'off_session', // Important: allows future payments without customer present
        })
        // Verify NO customer was passed
        expect(mockStripeInstance.setupIntents.create).not.toHaveBeenCalledWith(expect.objectContaining({ customer: expect.anything() }))
      })

      it('should handle Stripe API errors gracefully', async () => {
        const stripeError = new Error('Stripe API unavailable')
        ;(stripeError as any).type = 'api_error'
        mockStripeInstance.setupIntents.create.mockRejectedValueOnce(stripeError)

        await expect(stripeService.createOnboardingSetupIntent()).rejects.toThrow('Stripe API unavailable')
      })

      it('should return client_secret that can be used by frontend', async () => {
        // Verify the format matches what Stripe.js expects
        const mockClientSecret = 'seti_1ABC123_secret_XYZ789'

        mockStripeInstance.setupIntents.create.mockResolvedValueOnce({
          id: 'seti_1ABC123',
          client_secret: mockClientSecret,
          status: 'requires_payment_method',
        })

        const result = await stripeService.createOnboardingSetupIntent()

        // Client secret should contain the SetupIntent ID
        expect(result).toContain('seti_')
        expect(result).toContain('_secret_')
      })
    })
  })

  describe('📄 TEST 4: Invoices', () => {
    describe('getCustomerInvoices()', () => {
      it('should retrieve invoice list for customer with pagination', async () => {
        const mockCustomerId = 'cus_123'
        const mockInvoices = [
          { id: 'in_1', amount_due: 9999, status: 'paid' },
          { id: 'in_2', amount_due: 19999, status: 'open' },
        ]

        // Mock returns 2 invoices (limit=10, so no hasMore)
        mockStripeInstance.invoices.list.mockResolvedValueOnce({
          data: mockInvoices,
          has_more: false,
        })

        const result = await stripeService.getCustomerInvoices(mockCustomerId, { limit: 10 })

        expect(result).toEqual({
          invoices: mockInvoices,
          hasMore: false,
          lastInvoiceId: 'in_2',
        })
        expect(mockStripeInstance.invoices.list).toHaveBeenCalledWith({
          customer: mockCustomerId,
          limit: 11, // Fetches limit+1 to check hasMore
        })
      })

      it('should default to 10 invoices if limit not specified', async () => {
        const mockInvoice = { id: 'in_1', amount_due: 5000, status: 'paid' }
        mockStripeInstance.invoices.list.mockResolvedValueOnce({ data: [mockInvoice] })

        const result = await stripeService.getCustomerInvoices('cus_123')

        expect(result).toEqual({
          invoices: [mockInvoice],
          hasMore: false,
          lastInvoiceId: 'in_1',
        })
        expect(mockStripeInstance.invoices.list).toHaveBeenCalledWith({
          customer: 'cus_123',
          limit: 11, // Default 10 + 1 for hasMore check
        })
      })

      it('should handle pagination with starting_after parameter', async () => {
        const mockCustomerId = 'cus_123'
        const mockInvoices = [
          { id: 'in_3', amount_due: 7500, status: 'paid' },
          { id: 'in_4', amount_due: 8500, status: 'open' },
        ]

        mockStripeInstance.invoices.list.mockResolvedValueOnce({
          data: mockInvoices,
          has_more: false,
        })

        const result = await stripeService.getCustomerInvoices(mockCustomerId, {
          limit: 10,
          starting_after: 'in_2',
        })

        expect(result).toEqual({
          invoices: mockInvoices,
          hasMore: false,
          lastInvoiceId: 'in_4',
        })
        expect(mockStripeInstance.invoices.list).toHaveBeenCalledWith({
          customer: mockCustomerId,
          limit: 11,
          starting_after: 'in_2',
        })
      })

      it('should detect hasMore when result exceeds limit', async () => {
        const mockCustomerId = 'cus_123'
        // Return 11 invoices (limit=10, so hasMore=true)
        const mockInvoices = Array.from({ length: 11 }, (_, i) => ({
          id: `in_${i + 1}`,
          amount_due: 1000,
          status: 'paid',
        }))

        mockStripeInstance.invoices.list.mockResolvedValueOnce({
          data: mockInvoices,
          has_more: false,
        })

        const result = await stripeService.getCustomerInvoices(mockCustomerId, { limit: 10 })

        expect(result).toEqual({
          invoices: mockInvoices.slice(0, 10), // Only first 10 returned
          hasMore: true, // Detected from 11th invoice
          lastInvoiceId: 'in_10',
        })
      })
    })

    describe('getInvoicePdfUrl()', () => {
      it('should return PDF URL for invoice', async () => {
        const mockInvoiceId = 'in_pdf_123'
        const mockPdfUrl = 'https://stripe.com/invoices/in_pdf_123.pdf'

        mockStripeInstance.invoices.retrieve.mockResolvedValueOnce({
          id: mockInvoiceId,
          customer: 'cus_123',
          invoice_pdf: mockPdfUrl,
        })

        const result = await stripeService.getInvoicePdfUrl(mockInvoiceId, 'cus_123')

        expect(result).toBe(mockPdfUrl)
        expect(mockStripeInstance.invoices.retrieve).toHaveBeenCalledWith(mockInvoiceId)
      })

      it('should throw error if invoice has no PDF', async () => {
        const mockInvoiceId = 'in_no_pdf_123'

        mockStripeInstance.invoices.retrieve.mockResolvedValueOnce({
          id: mockInvoiceId,
          customer: 'cus_123',
          invoice_pdf: null, // No PDF available
        })

        await expect(stripeService.getInvoicePdfUrl(mockInvoiceId, 'cus_123')).rejects.toThrow(
          'Invoice in_no_pdf_123 does not have a PDF available',
        )
      })
    })
  })

  describe('🔄 TEST 5: Feature Syncing to Stripe', () => {
    describe('syncFeaturesToStripe()', () => {
      it('🔴 D5 · bloque P: nunca lee (ni le crea producto o precio a) un código de piloto como MESAS_SIN_RED', async () => {
        ;(prisma.feature.findMany as jest.Mock).mockResolvedValue([])

        await stripeService.syncFeaturesToStripe()

        const filtros = (prisma.feature.findMany as jest.Mock).mock.calls.map(([arg]) => arg.where)
        expect(filtros).toHaveLength(2) // las funciones por sincronizar y la relectura final
        for (const where of filtros) expect(where).toEqual({ active: true, code: { notIn: ['MESAS_SIN_RED'] } })
        expect(mockStripeInstance.products.create).not.toHaveBeenCalled()
      })

      it('should create Stripe products and prices for features without them', async () => {
        const mockFeatures: Partial<Feature>[] = [
          {
            id: 'feature_new',
            code: 'NEW_FEATURE',
            name: 'New Feature',
            description: 'A new premium feature',
            monthlyPrice: { toNumber: () => 99.99 } as any, // Decimal type with toNumber() method
            active: true,
            stripeProductId: null,
            stripePriceId: null,
          },
        ]

        ;(prisma.feature.findMany as jest.Mock).mockResolvedValueOnce(mockFeatures)

        // Mock: Create product
        mockStripeInstance.products.create.mockResolvedValueOnce({
          id: 'prod_new_123',
          name: 'New Feature',
        })

        // Mock: Create price
        mockStripeInstance.prices.create.mockResolvedValueOnce({
          id: 'price_new_123',
          product: 'prod_new_123',
          unit_amount: 9999, // $99.99 in cents
        })

        // Mock: Update feature with Stripe IDs
        ;(prisma.feature.update as jest.Mock).mockResolvedValueOnce({
          ...mockFeatures[0],
          stripeProductId: 'prod_new_123',
          stripePriceId: 'price_new_123',
        })

        // Mock: Final query
        ;(prisma.feature.findMany as jest.Mock).mockResolvedValueOnce([
          {
            ...mockFeatures[0],
            stripeProductId: 'prod_new_123',
            stripePriceId: 'price_new_123',
          },
        ])

        const result = await stripeService.syncFeaturesToStripe()

        expect(mockStripeInstance.products.create).toHaveBeenCalledWith({
          name: 'New Feature',
          description: 'A new premium feature',
          metadata: {
            featureId: 'feature_new',
            featureCode: 'NEW_FEATURE',
          },
        })

        expect(mockStripeInstance.prices.create).toHaveBeenCalledWith({
          product: 'prod_new_123',
          unit_amount: 9999, // $99.99 → 9999 cents
          currency: 'mxn',
          recurring: { interval: 'month' },
          metadata: {
            featureId: 'feature_new',
            featureCode: 'NEW_FEATURE',
          },
        })

        expect(result).toHaveLength(1)
        expect(result[0].stripePriceId).toBe('price_new_123')
      })

      it('should update existing Stripe products', async () => {
        const mockFeatures: Partial<Feature>[] = [
          {
            id: 'feature_existing',
            code: 'EXISTING_FEATURE',
            name: 'Updated Feature Name',
            description: 'Updated description',
            monthlyPrice: { toNumber: () => 149.99 } as any, // Decimal type with toNumber() method
            active: true,
            stripeProductId: 'prod_existing_123', // Already has product
            stripePriceId: 'price_existing_123',
          },
        ]

        ;(prisma.feature.findMany as jest.Mock).mockResolvedValueOnce(mockFeatures)

        mockStripeInstance.products.update.mockResolvedValueOnce({
          id: 'prod_existing_123',
          name: 'Updated Feature Name',
        })
        ;(prisma.feature.update as jest.Mock).mockResolvedValueOnce(mockFeatures[0])
        ;(prisma.feature.findMany as jest.Mock).mockResolvedValueOnce(mockFeatures)

        await stripeService.syncFeaturesToStripe()

        // Should update existing product, not create new one
        expect(mockStripeInstance.products.update).toHaveBeenCalledWith('prod_existing_123', {
          name: 'Updated Feature Name',
          description: 'Updated description',
        })
        expect(mockStripeInstance.products.create).not.toHaveBeenCalled()

        // Should NOT create new price (prices are immutable in Stripe)
        expect(mockStripeInstance.prices.create).not.toHaveBeenCalled()
      })

      it('should continue syncing even if one feature fails', async () => {
        const mockFeatures = [
          {
            id: 'f1',
            code: 'F1',
            name: 'Feature 1',
            monthlyPrice: { toNumber: () => 50 } as any,
            active: true,
            stripeProductId: null,
            stripePriceId: null,
          },
          {
            id: 'f2',
            code: 'F2',
            name: 'Feature 2',
            monthlyPrice: { toNumber: () => 100 } as any,
            active: true,
            stripeProductId: null,
            stripePriceId: null,
          },
        ]

        ;(prisma.feature.findMany as jest.Mock).mockResolvedValueOnce(mockFeatures)

        // First feature fails
        mockStripeInstance.products.create.mockRejectedValueOnce(new Error('Stripe API error'))

        // Second feature succeeds
        mockStripeInstance.products.create.mockResolvedValueOnce({ id: 'prod_f2' })
        mockStripeInstance.prices.create.mockResolvedValueOnce({ id: 'price_f2' })
        ;(prisma.feature.update as jest.Mock).mockResolvedValueOnce({})
        ;(prisma.feature.findMany as jest.Mock).mockResolvedValueOnce([])

        await stripeService.syncFeaturesToStripe()

        // Should attempt both
        expect(mockStripeInstance.products.create).toHaveBeenCalledTimes(2)
        // Should only update successful one
        expect(prisma.feature.update).toHaveBeenCalledTimes(1)
      })
    })
  })

  describe('🔐 TEST 6: Customer Portal', () => {
    describe('createCustomerPortalSession()', () => {
      it('should create billing portal session with return URL', async () => {
        const mockCustomerId = 'cus_123'
        const mockReturnUrl = 'https://example.com/dashboard/billing'
        const mockPortalUrl = 'https://billing.stripe.com/session/test_123'

        mockStripeInstance.billingPortal.sessions.create.mockResolvedValueOnce({
          id: 'bps_123',
          url: mockPortalUrl,
        })

        const result = await stripeService.createCustomerPortalSession(mockCustomerId, mockReturnUrl)

        expect(result).toBe(mockPortalUrl)
        expect(mockStripeInstance.billingPortal.sessions.create).toHaveBeenCalledWith({
          customer: mockCustomerId,
          return_url: mockReturnUrl,
        })
      })
    })
  })

  describe('🔄 TEST 7: Retry Logic & Error Handling', () => {
    it('should retry on transient Stripe errors', async () => {
      // Restore retry mock to test actual retry logic
      ;(retryUtils.retry as jest.Mock).mockRestore()
      ;(retryUtils.retry as jest.Mock).mockImplementation(async (fn, _options) => {
        // Simulate 2 retries, then success
        let attempts = 0
        while (attempts < 3) {
          try {
            return await fn()
          } catch (error) {
            attempts++
            if (attempts >= 3) throw error
          }
        }
      })
      ;(prisma.venue.findUnique as jest.Mock).mockResolvedValue({
        id: 'venue_retry',
        stripeCustomerId: null,
      })

      // First 2 calls fail, 3rd succeeds
      mockStripeInstance.customers.create
        .mockRejectedValueOnce({ type: 'api_error', message: 'Transient error' })
        .mockRejectedValueOnce({ type: 'api_error', message: 'Transient error' })
        .mockResolvedValueOnce({ id: 'cus_success_after_retry' })
      ;(prisma.venue.updateMany as jest.Mock).mockResolvedValue({ count: 1 })

      const result = await stripeService.getOrCreateStripeCustomer('venue_retry', 'test@example.com', 'Test User')

      expect(result).toBe('cus_success_after_retry')
    })

    it('should not retry on permanent Stripe errors (invalid_request_error)', async () => {
      ;(retryUtils.shouldRetryStripeError as jest.Mock).mockReturnValue(false)
      ;(prisma.venue.findUnique as jest.Mock).mockResolvedValue({
        id: 'venue_permanent_error',
        stripeCustomerId: null,
      })

      // Permanent error (e.g., invalid API key)
      const stripeError = new Error('Invalid API key')
      ;(stripeError as any).type = 'invalid_request_error'
      mockStripeInstance.customers.create.mockRejectedValueOnce(stripeError)

      await expect(stripeService.getOrCreateStripeCustomer('venue_permanent_error', 'test@example.com', 'Test User')).rejects.toThrow(
        'Invalid API key',
      )
    })
  })

  describe('🗓️ TEST 8: PLAN_PRO subscription helpers', () => {
    describe('setSubscriptionCancelAtPeriodEnd()', () => {
      it('should schedule cancellation at period end (cancel=true) WITHOUT touching the VenueFeature row', async () => {
        const mockSubId = 'sub_plan_pro'

        mockStripeInstance.subscriptions.update.mockResolvedValueOnce({
          id: mockSubId,
          cancel_at_period_end: true,
        })

        const result = await stripeService.setSubscriptionCancelAtPeriodEnd(mockSubId, true)

        // Uses subscriptions.update (NOT subscriptions.cancel — never immediate)
        expect(mockStripeInstance.subscriptions.update).toHaveBeenCalledWith(mockSubId, { cancel_at_period_end: true })
        expect(mockStripeInstance.subscriptions.cancel).not.toHaveBeenCalled()
        // Must NOT deactivate the VenueFeature (venue stays entitled until period end)
        expect(prisma.venueFeature.updateMany).not.toHaveBeenCalled()
        expect(prisma.venueFeature.update).not.toHaveBeenCalled()
        // Returns the updated Stripe subscription
        expect((result as any).cancel_at_period_end).toBe(true)
      })

      it('should reactivate a scheduled cancellation (cancel=false)', async () => {
        const mockSubId = 'sub_plan_pro'

        mockStripeInstance.subscriptions.update.mockResolvedValueOnce({
          id: mockSubId,
          cancel_at_period_end: false,
        })

        const result = await stripeService.setSubscriptionCancelAtPeriodEnd(mockSubId, false)

        expect(mockStripeInstance.subscriptions.update).toHaveBeenCalledWith(mockSubId, { cancel_at_period_end: false })
        expect((result as any).cancel_at_period_end).toBe(false)
      })

      it('should propagate Stripe errors', async () => {
        const stripeError = new Error('No such subscription')
        ;(stripeError as any).type = 'invalid_request_error'
        mockStripeInstance.subscriptions.update.mockRejectedValueOnce(stripeError)

        await expect(stripeService.setSubscriptionCancelAtPeriodEnd('sub_missing', true)).rejects.toThrow('No such subscription')
      })

      it('sends the owner reason in the SAME update as cancel_at_period_end', async () => {
        mockStripeInstance.subscriptions.update.mockResolvedValueOnce({ id: 'sub_plan_pro', cancel_at_period_end: true })
        await stripeService.setSubscriptionCancelAtPeriodEnd('sub_plan_pro', true, { feedback: 'too_expensive', comment: 'Caro' })
        expect(mockStripeInstance.subscriptions.update).toHaveBeenCalledWith('sub_plan_pro', {
          cancel_at_period_end: true,
          cancellation_details: { feedback: 'too_expensive', comment: 'Caro' },
        })
      })

      it('never sends a reason when reactivating', async () => {
        mockStripeInstance.subscriptions.update.mockResolvedValueOnce({ id: 'sub_plan_pro', cancel_at_period_end: false })
        await stripeService.setSubscriptionCancelAtPeriodEnd('sub_plan_pro', false, { feedback: 'unused' })
        expect(mockStripeInstance.subscriptions.update).toHaveBeenCalledWith('sub_plan_pro', { cancel_at_period_end: false })
      })
    })

    describe('retrievePlanSubscription()', () => {
      it('should return the typed summary the plan endpoint needs (incl. createdAt + active discount)', async () => {
        const mockSubId = 'sub_plan_pro'
        const periodEndSec = 1893456000 // 2030-01-01T00:00:00Z
        const createdSec = 1735689600 // 2025-01-01T00:00:00Z

        mockStripeInstance.subscriptions.retrieve.mockResolvedValueOnce({
          id: mockSubId,
          status: 'active',
          cancel_at_period_end: true,
          current_period_end: periodEndSec,
          created: createdSec,
          discount: { id: 'di_1', coupon: { id: 'RETENTION_30_3M' } }, // single-discount form
          items: {
            data: [{ price: { recurring: { interval: 'month' }, unit_amount: 115884 } }],
          },
        })

        const result = await stripeService.retrievePlanSubscription(mockSubId)

        expect(mockStripeInstance.subscriptions.retrieve).toHaveBeenCalledWith(mockSubId, {
          expand: ['discounts.source.coupon.applies_to', 'latest_invoice'],
        })
        expect(result).toEqual({
          status: 'active',
          cobrando: false,
          cancelAtPeriodEnd: true,
          currentPeriodEnd: new Date(periodEndSec * 1000),
          createdAt: new Date(createdSec * 1000),
          hasActiveDiscount: true,
          interval: 'month',
          grossAmountCents: 115884,
          pausedUntil: null,
          // D5: un cupón sin su detalle (sólo id) no se adivina: se muestra el precio de lista.
          descuento: null,
          // Planes editables (B2, Task 7): una suscripción de hoy no es una prueba sin tarjeta y no lee nada más de Stripe (sin
          // `conTarjeta`, la tarjeta ni se pide: `faltaTarjeta` y `tarjetaQueCobrara` no vienen).
          sinTarjeta: false,
          trialEnd: null,
          // `cancel_at_period_end`: al terminar no se cobrará.
          noHabraCobro: true,
        })
      })

      it('B4: trialDays sale de trial_end − trial_start de ESA suscripción (14 días), y no viene sin prueba', async () => {
        const start = 1735689600
        mockStripeInstance.subscriptions.retrieve.mockResolvedValueOnce({
          id: 'sub_plan_pro',
          status: 'trialing',
          trial_start: start,
          trial_end: start + 14 * 86400,
          items: { data: [{ price: { recurring: { interval: 'month' }, unit_amount: 115884 } }] },
        })
        expect((await stripeService.retrievePlanSubscription('sub_plan_pro')).trialDays).toBe(14)
        mockStripeInstance.subscriptions.retrieve.mockResolvedValueOnce({
          id: 'sub_plan_pro',
          status: 'active',
          items: { data: [{ price: { recurring: { interval: 'month' }, unit_amount: 115884 } }] },
        })
        expect(await stripeService.retrievePlanSubscription('sub_plan_pro')).not.toHaveProperty('trialDays')
      })

      it.each([
        ['draft', true],
        ['open', false],
        ['paid', false],
        ['void', false],
      ])('cobrando: sólo con la factura en borrador (%s)', async (status, cobrando) => {
        mockStripeInstance.subscriptions.retrieve.mockResolvedValueOnce({
          id: 'sub_plan_pro',
          status: 'active',
          latest_invoice: { id: 'in_1', status },
          items: { data: [] },
        })
        expect((await stripeService.retrievePlanSubscription('sub_plan_pro')).cobrando).toBe(cobrando)
      })

      it('C5 (la B): con tiempo máximo, UNA llamada con ese tiempo y sin reintentos (ni los de retry ni los del SDK)', async () => {
        const timeout = Object.assign(new Error('Request aborted due to timeout being reached (3000ms)'), { type: 'StripeConnectionError' })
        mockStripeInstance.subscriptions.retrieve.mockRejectedValueOnce(timeout)
        await expect(stripeService.retrievePlanSubscription('sub_b', { timeoutMs: 3000 })).rejects.toBe(timeout)
        expect(mockStripeInstance.subscriptions.retrieve.mock.calls).toEqual([
          ['sub_b', { expand: ['discounts.source.coupon.applies_to', 'latest_invoice'] }, { timeout: 3000, maxNetworkRetries: 0 }],
        ])
        expect(retryUtils.retry).not.toHaveBeenCalled()
        // Sin el tiempo máximo, como siempre: con retry y sin opciones de la petición
        mockStripeInstance.subscriptions.retrieve.mockResolvedValueOnce({
          id: 'sub_p',
          status: 'active',
          created: 1735689600,
          items: { data: [] },
        })
        await stripeService.retrievePlanSubscription('sub_p')
        expect(mockStripeInstance.subscriptions.retrieve).toHaveBeenLastCalledWith('sub_p', {
          expand: ['discounts.source.coupon.applies_to', 'latest_invoice'],
        })
        expect(retryUtils.retry).toHaveBeenCalledTimes(1)
      })

      it('D5: con el cupón expandido (30 % por 3 meses) devuelve el descuento con su fecha de fin', async () => {
        const fin = 1801000000
        mockStripeInstance.subscriptions.retrieve.mockResolvedValueOnce({
          id: 'sub_d5',
          status: 'active',
          created: 1735689600,
          discounts: [
            { id: 'di_1', source: { type: 'coupon', coupon: { id: 'RETENTION_30_3M', percent_off: 30, duration: 'repeating' } }, end: fin },
          ],
          items: { data: [{ price: { recurring: { interval: 'month' }, unit_amount: 115884 } }] },
        })
        const result = await stripeService.retrievePlanSubscription('sub_d5')
        expect(result.descuento).toEqual({ percentOff: 30, amountOffCents: null, duration: 'repeating', endsAt: new Date(fin * 1000) })
        expect(result.grossAmountCents).toBe(115884)
      })

      /**
       * 🔴 Defecto real (27-sep): la API que fija el SDK (2025-09-30.clover) ya NO trae el fin del periodo en la
       * suscripción, sino en su renglón. Se leía de la suscripción y salía siempre `null`.
       */
      it('🔴 lee el fin del periodo del renglón cuando la suscripción no lo trae (forma real de la API clover)', async () => {
        const periodEndSec = 1893456000 // 2030-01-01T00:00:00Z
        mockStripeInstance.subscriptions.retrieve.mockResolvedValueOnce({
          id: 'sub_clover',
          status: 'active',
          cancel_at_period_end: false,
          created: 1735689600,
          items: {
            data: [
              {
                current_period_start: periodEndSec - 31 * 86400,
                current_period_end: periodEndSec,
                price: { recurring: { interval: 'month' }, unit_amount: 115884 },
              },
            ],
          },
        })

        const r = await stripeService.retrievePlanSubscription('sub_clover')
        expect(r.currentPeriodEnd).toEqual(new Date(periodEndSec * 1000))
      })

      /**
       * 🔴 Codex N3 (ronda 4, P1): nadie leía `pause_collection`, y por eso el servidor no sabía que la cobranza ya
       * estaba pausada — pedir la pausa otra vez la EXTENDÍA dos meses más, sin límite, conservando el acceso.
       */
      it('🔴 expone hasta cuándo está PAUSADA la cobranza', async () => {
        const reanuda = 1893456000
        mockStripeInstance.subscriptions.retrieve.mockResolvedValueOnce({
          id: 'sub_pausada',
          status: 'active',
          cancel_at_period_end: false,
          current_period_end: reanuda,
          created: 1735689600,
          pause_collection: { behavior: 'mark_uncollectible', resumes_at: reanuda },
          items: { data: [{ price: { recurring: { interval: 'month' }, unit_amount: 115884 } }] },
        })

        const r = await stripeService.retrievePlanSubscription('sub_pausada')
        expect(r.pausedUntil).toEqual(new Date(reanuda * 1000))
      })

      it('🔴 una pausa INDEFINIDA (sin fecha de reanudación) también cuenta como pausada', async () => {
        mockStripeInstance.subscriptions.retrieve.mockResolvedValueOnce({
          id: 'sub_pausada_sin_fin',
          status: 'active',
          cancel_at_period_end: false,
          current_period_end: 1893456000,
          created: 1735689600,
          pause_collection: { behavior: 'mark_uncollectible' },
          items: { data: [{ price: { recurring: { interval: 'month' }, unit_amount: 115884 } }] },
        })

        const r = await stripeService.retrievePlanSubscription('sub_pausada_sin_fin')
        expect(r.pausedUntil).not.toBeNull()
      })

      it('sin pausa, `pausedUntil` es null', async () => {
        mockStripeInstance.subscriptions.retrieve.mockResolvedValueOnce({
          id: 'sub_normal',
          status: 'active',
          cancel_at_period_end: false,
          current_period_end: 1893456000,
          created: 1735689600,
          items: { data: [{ price: { recurring: { interval: 'month' }, unit_amount: 115884 } }] },
        })

        const r = await stripeService.retrievePlanSubscription('sub_normal')
        expect(r.pausedUntil).toBeNull()
      })

      it('should detect an active discount from the discounts[] array form', async () => {
        mockStripeInstance.subscriptions.retrieve.mockResolvedValueOnce({
          id: 'sub_disc_array',
          status: 'active',
          cancel_at_period_end: false,
          current_period_end: 1893456000,
          created: 1735689600,
          discounts: [{ id: 'di_2' }], // newer discounts[] form
          items: { data: [{ price: { recurring: { interval: 'month' }, unit_amount: 115884 } }] },
        })

        const result = await stripeService.retrievePlanSubscription('sub_disc_array')
        expect(result.hasActiveDiscount).toBe(true)
      })

      it('should normalize a yearly interval', async () => {
        mockStripeInstance.subscriptions.retrieve.mockResolvedValueOnce({
          id: 'sub_yearly',
          status: 'active',
          cancel_at_period_end: false,
          current_period_end: 1893456000,
          items: { data: [{ price: { recurring: { interval: 'year' }, unit_amount: 1390608 } }] },
        })

        const result = await stripeService.retrievePlanSubscription('sub_yearly')

        expect(result.interval).toBe('year')
        expect(result.cancelAtPeriodEnd).toBe(false)
        expect(result.hasActiveDiscount).toBe(false) // no discount field/array
      })

      it('should null out missing/unknown fields (no period end, no created, weekly interval, no unit_amount)', async () => {
        mockStripeInstance.subscriptions.retrieve.mockResolvedValueOnce({
          id: 'sub_sparse',
          status: 'incomplete',
          // cancel_at_period_end absent → false
          // current_period_end absent → currentPeriodEnd null
          // created absent → createdAt null
          items: { data: [{ price: { recurring: { interval: 'week' } } }] },
        })

        const result = await stripeService.retrievePlanSubscription('sub_sparse')

        expect(result).toEqual({
          status: 'incomplete',
          cancelAtPeriodEnd: false,
          currentPeriodEnd: null,
          createdAt: null,
          hasActiveDiscount: false,
          interval: null, // 'week' is neither month nor year
          grossAmountCents: null,
          pausedUntil: null,
          descuento: null,
          sinTarjeta: false,
          trialEnd: null,
          noHabraCobro: false,
          cobrando: false,
        })
      })

      it('should propagate Stripe errors', async () => {
        const stripeError = new Error('No such subscription')
        ;(stripeError as any).type = 'invalid_request_error'
        mockStripeInstance.subscriptions.retrieve.mockRejectedValueOnce(stripeError)

        await expect(stripeService.retrievePlanSubscription('sub_missing')).rejects.toThrow('No such subscription')
      })
    })
  })
})
