/**
 * Onboarding Controller Tests
 *
 * Tests for onboarding-specific endpoints:
 * 1. createSetupIntent - Creates Stripe SetupIntent for card validation during onboarding
 */

import { Request, Response, NextFunction } from 'express'
import { createSetupIntent, getOnboardingProgress } from '../../../../src/controllers/onboarding.controller'
import * as stripeService from '../../../../src/services/stripe.service'
import { definicionV2DePrueba, punteroA } from '@tests/__helpers__/planOfferFixtures'

// Mock Stripe service
jest.mock('../../../../src/services/stripe.service', () => ({
  __esModule: true,
  createOnboardingSetupIntent: jest.fn(),
}))

// Mocks para GET progress (planQuote): sin base de datos ni venue real.
jest.mock('../../../../src/services/onboarding/onboardingProgress.service', () => ({
  __esModule: true,
  getOnboardingProgress: jest.fn(),
  getOnboardingCompletionPercentage: jest.fn(),
  parseV2Step8: jest.fn(),
  resolveTpvPurchaseForOnboarding: jest.fn(),
}))
jest.mock('../../../../src/services/onboarding/ensureVenue.service', () => ({
  __esModule: true,
  ensureVenueForOnboarding: jest.fn(),
}))
jest.mock('../../../../src/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    launchCampaign: { findUnique: jest.fn() },
    organization: { findUnique: jest.fn() },
    // Planes libres (A1): sin puntero (undefined) la cotización sale como hoy; con una versión, de ella.
    planOfferPointer: { findUnique: jest.fn() },
  },
}))

// Mock logger
jest.mock('../../../../src/config/logger', () => ({
  __esModule: true,
  default: {
    info: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
    debug: jest.fn(),
  },
}))

describe('Onboarding Controller', () => {
  let mockRequest: Partial<Request>
  let mockResponse: Partial<Response>
  let mockNext: NextFunction

  beforeEach(() => {
    jest.clearAllMocks()

    mockRequest = {
      authContext: {
        userId: 'user_123',
        orgId: 'org_123',
        venueId: '', // Empty during onboarding - venue doesn't exist yet
        role: 'OWNER',
      },
    }

    mockResponse = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    }

    mockNext = jest.fn()
  })

  describe('POST /api/v1/onboarding/setup-intent', () => {
    describe('createSetupIntent()', () => {
      it('should create SetupIntent and return client secret', async () => {
        const mockClientSecret = 'seti_test_secret_123'
        ;(stripeService.createOnboardingSetupIntent as jest.Mock).mockResolvedValueOnce(mockClientSecret)

        await createSetupIntent(mockRequest as Request, mockResponse as Response, mockNext)

        expect(stripeService.createOnboardingSetupIntent).toHaveBeenCalledTimes(1)
        expect(mockResponse.status).toHaveBeenCalledWith(200)
        expect(mockResponse.json).toHaveBeenCalledWith({
          success: true,
          data: {
            clientSecret: mockClientSecret,
          },
        })
        expect(mockNext).not.toHaveBeenCalled()
      })

      it('should call next with error when Stripe service fails', async () => {
        const mockError = new Error('Stripe API error')
        ;(stripeService.createOnboardingSetupIntent as jest.Mock).mockRejectedValueOnce(mockError)

        await createSetupIntent(mockRequest as Request, mockResponse as Response, mockNext)

        expect(stripeService.createOnboardingSetupIntent).toHaveBeenCalledTimes(1)
        expect(mockNext).toHaveBeenCalledWith(mockError)
        expect(mockResponse.status).not.toHaveBeenCalled()
        expect(mockResponse.json).not.toHaveBeenCalled()
      })

      it('should handle rate limiting errors from Stripe', async () => {
        const rateLimitError = new Error('Rate limit exceeded')
        ;(rateLimitError as any).type = 'rate_limit_error'
        ;(stripeService.createOnboardingSetupIntent as jest.Mock).mockRejectedValueOnce(rateLimitError)

        await createSetupIntent(mockRequest as Request, mockResponse as Response, mockNext)

        expect(mockNext).toHaveBeenCalledWith(rateLimitError)
      })

      it('should handle invalid API key errors from Stripe', async () => {
        const authError = new Error('Invalid API key')
        ;(authError as any).type = 'authentication_error'
        ;(stripeService.createOnboardingSetupIntent as jest.Mock).mockRejectedValueOnce(authError)

        await createSetupIntent(mockRequest as Request, mockResponse as Response, mockNext)

        expect(mockNext).toHaveBeenCalledWith(authError)
      })

      it('should work without authContext (though route requires auth)', async () => {
        // The endpoint requires auth middleware, but controller doesn't use authContext
        // This test verifies the controller doesn't crash if authContext is missing
        const requestWithoutAuth: Partial<Request> = {}
        const mockClientSecret = 'seti_no_auth_secret'
        ;(stripeService.createOnboardingSetupIntent as jest.Mock).mockResolvedValueOnce(mockClientSecret)

        await createSetupIntent(requestWithoutAuth as Request, mockResponse as Response, mockNext)

        expect(mockResponse.status).toHaveBeenCalledWith(200)
        expect(mockResponse.json).toHaveBeenCalledWith({
          success: true,
          data: { clientSecret: mockClientSecret },
        })
      })
    })
  })
})

describe('GET progress — planQuote', () => {
  it('manda el precio sin IVA junto al precio con IVA, y no quita nada de lo viejo', async () => {
    const onboardingProgressService = jest.requireMock('../../../../src/services/onboarding/onboardingProgress.service')
    const ensureVenue = jest.requireMock('../../../../src/services/onboarding/ensureVenue.service')
    onboardingProgressService.getOnboardingProgress.mockResolvedValue({
      id: 'p1',
      currentStep: 1,
      launchCampaignId: null,
      termsVersion: null,
    })
    onboardingProgressService.getOnboardingCompletionPercentage.mockResolvedValue(0)
    onboardingProgressService.parseV2Step8.mockReturnValue(null)
    ensureVenue.ensureVenueForOnboarding.mockResolvedValue(null)

    const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis(), set: jest.fn().mockReturnThis() }
    const next = jest.fn()
    await getOnboardingProgress({ params: { organizationId: 'org_1' } } as unknown as Request, res as unknown as Response, next)

    expect(next).not.toHaveBeenCalled()
    const body = res.json.mock.calls[0][0]
    expect(body.progress.planQuote.tiers.PRO).toMatchObject({
      monthlyCents: 115884,
      annualCents: 1158840,
      monthlyNetCents: 99900,
      annualNetCents: 999000,
      intro: { monthlyCents: 69484 },
    })
    expect(body.progress.planQuote.tiers.PREMIUM).toMatchObject({
      monthlyCents: 197084,
      annualCents: 1970840,
      monthlyNetCents: 169900,
      annualNetCents: 1699000,
      intro: null,
    })
  })
})

describe('GET progress — planQuote con una oferta v2 (Planes libres, A1)', () => {
  it('los precios y los días de Pro y Premium salen de la v2, no de lo de hoy', async () => {
    const onboardingProgressService = jest.requireMock('../../../../src/services/onboarding/onboardingProgress.service')
    const ensureVenue = jest.requireMock('../../../../src/services/onboarding/ensureVenue.service')
    const prisma = jest.requireMock('../../../../src/utils/prismaClient').default
    onboardingProgressService.getOnboardingProgress.mockResolvedValue({
      id: 'p1',
      currentStep: 1,
      launchCampaignId: null,
      termsVersion: null,
    })
    onboardingProgressService.getOnboardingCompletionPercentage.mockResolvedValue(0)
    onboardingProgressService.parseV2Step8.mockReturnValue(null)
    ensureVenue.ensureVenueForOnboarding.mockResolvedValue(null)
    // Pro mensual a 129900 + IVA y 21 días: ni uno ni otro existen en lo de hoy.
    const d = definicionV2DePrueba()
    Object.assign(d.planes[2], { trialDays: 21, monthly: { netCents: 129900, grossCents: 150684, stripePriceId: 'price_v2_pro_m' } })
    prisma.planOfferPointer.findUnique.mockResolvedValueOnce(punteroA('cv4', 4, d))

    const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis(), set: jest.fn().mockReturnThis() }
    const next = jest.fn()
    await getOnboardingProgress({ params: { organizationId: 'org_1' } } as unknown as Request, res as unknown as Response, next)

    expect(next).not.toHaveBeenCalled()
    const planQuote = res.json.mock.calls[0][0].progress.planQuote
    expect(planQuote.trialDays).toBe(21)
    expect(planQuote.tiers.PRO).toEqual({
      monthlyCents: 150684,
      annualCents: 1158840,
      monthlyNetCents: 129900,
      annualNetCents: 999000,
      intro: null,
    })
    expect(planQuote.tiers.PREMIUM).toEqual({
      monthlyCents: 197084,
      annualCents: 1970840,
      monthlyNetCents: 169900,
      annualNetCents: 1699000,
      intro: null,
    })
    expect(planQuote.oferta).toMatchObject({ versionNumber: 4 })
  })
})

describe('GET progress — la liga de un plan oculto que se guardó con la cuenta', () => {
  const GUARDADA = 'liga_de_la_cuenta_0001'
  const DE_LA_PETICION = 'liga_abierta_despues_2'
  /** Pro oculto con la guardada y Premium con la otra: lo que sale a la venta dice con cuál se cotizó. */
  const aLaVenta = async (v2SetupData: unknown, query?: object) => {
    const onboardingProgressService = jest.requireMock('../../../../src/services/onboarding/onboardingProgress.service')
    const ensureVenue = jest.requireMock('../../../../src/services/onboarding/ensureVenue.service')
    const prisma = jest.requireMock('../../../../src/utils/prismaClient').default
    onboardingProgressService.getOnboardingProgress.mockResolvedValue({ id: 'p1', launchCampaignId: null, termsVersion: null, v2SetupData })
    onboardingProgressService.getOnboardingCompletionPercentage.mockResolvedValue(0)
    ensureVenue.ensureVenueForOnboarding.mockResolvedValue(null)
    const d = definicionV2DePrueba()
    Object.assign(d.planes[2], { estado: 'OCULTO', ligaToken: GUARDADA })
    Object.assign(d.planes[3], { estado: 'OCULTO', ligaToken: DE_LA_PETICION })
    prisma.planOfferPointer.findUnique.mockResolvedValueOnce(punteroA('cv4', 4, d))

    const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis(), set: jest.fn().mockReturnThis() }
    await getOnboardingProgress({ params: { organizationId: 'org_1' }, query } as unknown as Request, res as unknown as Response, jest.fn())
    expect(res.set).toHaveBeenCalledWith('Cache-Control', 'no-store')
    const { PRO, PREMIUM } = res.json.mock.calls[0][0].progress.planQuote.oferta.planes
    return [PRO.onSale && 'PRO', PREMIUM.onSale && 'PREMIUM'].filter(Boolean)
  }
  const conGuardada = { hybrid: { ligaDelPlan: GUARDADA } }

  it('🔴 sin `?liga=` (otro aparato), cotiza con la guardada', async () => {
    expect(await aLaVenta(conGuardada)).toEqual(['PRO'])
  })

  it('🔴 la de la petición manda: pudo abrir otra liga después', async () => {
    expect(await aLaVenta(conGuardada, { liga: DE_LA_PETICION })).toEqual(['PREMIUM'])
  })

  it.each([[['a', 'b']], ['x'.repeat(65)], ['']])('una `?liga=` que no es una clave (%p) no tapa la guardada', async liga => {
    expect(await aLaVenta(conGuardada, { liga })).toEqual(['PRO'])
  })

  it.each([[null], [{}], [{ step2: {} }], [{ hybrid: { hybridOfferSlug: 'x' } }], [{ hybrid: { ligaDelPlan: 7 } }]])(
    'sin una guardada (%p) no se ofrece ningún plan oculto',
    async v2SetupData => {
      expect(await aLaVenta(v2SetupData)).toEqual([])
    },
  )
})

describe('GET progress — negocio sugerido (27-oct)', () => {
  const pedir = async (acquisitionSource: string | null, org: { name: string; phone: string | null } | null) => {
    const onboardingProgressService = jest.requireMock('../../../../src/services/onboarding/onboardingProgress.service')
    const ensureVenue = jest.requireMock('../../../../src/services/onboarding/ensureVenue.service')
    const prismaMock = jest.requireMock('../../../../src/utils/prismaClient').default
    onboardingProgressService.getOnboardingProgress.mockResolvedValue({
      id: 'p1',
      currentStep: 0,
      launchCampaignId: null,
      termsVersion: null,
      acquisitionSource,
    })
    onboardingProgressService.getOnboardingCompletionPercentage.mockResolvedValue(0)
    onboardingProgressService.parseV2Step8.mockReturnValue(null)
    ensureVenue.ensureVenueForOnboarding.mockResolvedValue(null)
    prismaMock.organization.findUnique.mockResolvedValue(org)
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis(), set: jest.fn().mockReturnThis() }
    await getOnboardingProgress({ params: { organizationId: 'org_1' } } as unknown as Request, res as unknown as Response, jest.fn())
    return res.json.mock.calls[0][0].progress
  }

  it('alta de la landing: regresa el nombre y el WhatsApp que ya escribió', async () => {
    const progress = await pedir('landing_oferta', { name: 'Tacos Lupita', phone: '5512345678' })
    expect(progress.suggestedBusiness).toEqual({ name: 'Tacos Lupita', phone: '5512345678' })
  })

  it('no sugiere el relleno «Nuevo Negocio» ni nada en el registro directo', async () => {
    expect((await pedir('landing_contacto', { name: 'Nuevo Negocio', phone: '' })).suggestedBusiness).toBeUndefined()
    expect((await pedir('dashboard_signup', { name: 'Algo', phone: null })).suggestedBusiness).toBeUndefined()
  })
})

describe('Onboarding SetupIntent - Integration Scenarios', () => {
  let mockRequest: Partial<Request>
  let mockResponse: Partial<Response>
  let mockNext: NextFunction

  beforeEach(() => {
    jest.clearAllMocks()

    mockRequest = {
      authContext: {
        userId: 'user_integration_test',
        orgId: 'org_integration_test',
        venueId: '', // Empty during onboarding
        role: 'OWNER',
      },
    }

    mockResponse = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    }

    mockNext = jest.fn()
  })

  describe('Onboarding Flow Scenarios', () => {
    it('Scenario 1: User selects features, gets SetupIntent for card validation', async () => {
      // Simulates: User selected CHATBOT + ANALYTICS, dialog opens, needs SetupIntent
      const mockClientSecret = 'seti_features_selected_secret'
      ;(stripeService.createOnboardingSetupIntent as jest.Mock).mockResolvedValueOnce(mockClientSecret)

      await createSetupIntent(mockRequest as Request, mockResponse as Response, mockNext)

      // Frontend will use this clientSecret with Stripe.js to validate card
      expect(mockResponse.json).toHaveBeenCalledWith({
        success: true,
        data: { clientSecret: mockClientSecret },
      })
    })

    it('Scenario 2: Multiple SetupIntent requests (user reopens dialog)', async () => {
      // User might close and reopen the payment dialog multiple times
      // Each time a new SetupIntent should be created
      const secrets = ['seti_first', 'seti_second', 'seti_third']

      for (const secret of secrets) {
        ;(stripeService.createOnboardingSetupIntent as jest.Mock).mockResolvedValueOnce(secret)

        await createSetupIntent(mockRequest as Request, mockResponse as Response, mockNext)

        expect(mockResponse.json).toHaveBeenCalledWith({
          success: true,
          data: { clientSecret: secret },
        })
      }

      expect(stripeService.createOnboardingSetupIntent).toHaveBeenCalledTimes(3)
    })

    it('Scenario 3: Stripe temporarily unavailable, should propagate error', async () => {
      // Stripe has occasional outages - frontend should handle gracefully
      const stripeDownError = new Error('Stripe service temporarily unavailable')
      ;(stripeDownError as any).type = 'api_connection_error'
      ;(stripeService.createOnboardingSetupIntent as jest.Mock).mockRejectedValueOnce(stripeDownError)

      await createSetupIntent(mockRequest as Request, mockResponse as Response, mockNext)

      // Error should be passed to error handler middleware
      expect(mockNext).toHaveBeenCalledWith(stripeDownError)
      // Response should NOT have been sent
      expect(mockResponse.status).not.toHaveBeenCalled()
    })
  })
})
