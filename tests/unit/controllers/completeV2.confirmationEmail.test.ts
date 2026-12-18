/**
 * completeV2Onboarding — plan confirmation email + venue.language persistence
 *
 * Covers Task 5 (send confirmation email after PLAN_PRO subscription) and Task 11
 * (persist the wizard locale onto Venue.language) of the subscription-lifecycle-emails plan.
 *
 * Mocks every collaborator (services + prisma + email + resolver) so the controller
 * runs in isolation, mirroring the mock-first pattern in
 * tests/unit/controllers/onboarding/onboarding.controller.test.ts.
 */

import { Request, Response, NextFunction } from 'express'

// --- Mocks (declared before importing the controller) ---

jest.mock('../../../src/services/onboarding/onboardingProgress.service', () => ({
  __esModule: true,
  getV2SetupDataForCompletion: jest.fn(),
  parseV2Plan: jest.fn(),
}))

jest.mock('../../../src/services/onboarding/venueCreation.service', () => ({
  __esModule: true,
  createVenueFromOnboarding: jest.fn(),
  applyBusinessInfoToVenue: jest.fn().mockResolvedValue(undefined),
}))

jest.mock('../../../src/services/resend.service', () => ({
  __esModule: true,
  sendOnboardingWelcomeEmail: jest.fn().mockResolvedValue(true),
}))

jest.mock('../../../src/services/onboarding/ensureVenue.service', () => ({
  __esModule: true,
  ensureVenueForOnboarding: jest.fn(),
}))

jest.mock('../../../src/services/onboarding/signup.service', () => ({ __esModule: true }))
jest.mock('../../../src/services/onboarding/testPaymentLink.service', () => ({ __esModule: true }))

jest.mock('../../../src/services/billing/nombresDeLosPlanes', () => ({
  nombresDeLosPlanes: jest.fn().mockResolvedValue({ FREE: 'Gratis', PRO: 'Pro', PREMIUM: 'Premium' }),
}))
jest.mock('../../../src/services/billing/precioDelPlan', () => ({
  resolverPrecioDelPlan: jest.fn().mockResolvedValue({ priceId: 'price_x', unitAmount: 0 }),
  // Codex b2-code r5 A: el `catch` del alta larga pregunta `instanceof LecturaDeLaOfertaFallida`; aquí ninguna lectura falla.
  LecturaDeLaOfertaFallida: class LecturaDeLaOfertaFallida extends Error {},
}))
jest.mock('../../../src/services/stripe.service', () => ({
  __esModule: true,
  createOnboardingSetupIntent: jest.fn(),
  createPlanSetupIntent: jest.fn(),
  createPlanSubscription: jest.fn().mockResolvedValue({ subscriptionId: 'sub_123' }),
  // Planes editables F2 (Task 9): el alta sin versión del editor entra con la vigente leída al crear.
  versionDeFuncionesVigente: jest.fn().mockResolvedValue(1),
  // La fecha del siguiente cobro la da Stripe (`current_period_end`), nunca «hoy + 30 días».
  retrievePlanSubscription: jest.fn().mockResolvedValue({ currentPeriodEnd: new Date('2026-11-20T18:00:00Z') }),
  // Concede lo cobrado; con un código que no es de tier, el negocio conserva el tier pedido (lo que miden estas pruebas).
  entregarSuscripcionDePlan: jest.fn().mockResolvedValue({
    venueId: 'venue_1',
    featureId: 'f',
    featureCode: 'PLAN_COBRADO',
    subscriptionId: 'sub_123',
    endDate: null,
  }),
  getOrCreateStripeCustomer: jest.fn().mockResolvedValue('cus_123'),
}))

// V5-A paso 6: el cobro pasa por la regla común (probada en su suite); aquí deja pasar para medir el CORREO.
jest.mock('../../../src/services/access/autorizarObligacionNueva', () => ({
  autorizarObligacionNueva: (_v: string, _c: string, _i: unknown, crear: () => Promise<unknown>) => crear(),
}))

jest.mock('../../../src/services/access/planNotification.service', () => ({
  __esModule: true,
  resolvePlanNotificationTarget: jest.fn(),
}))

jest.mock('../../../src/services/email.service', () => ({
  __esModule: true,
  default: { sendPlanConfirmationEmail: jest.fn().mockResolvedValue(true) },
}))

jest.mock('../../../src/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() },
}))

jest.mock('../../../src/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    $transaction: jest.fn(),
    $queryRaw: jest.fn(),
    hybridPurchase: { findFirst: jest.fn().mockResolvedValue(null) },
    onboardingProgress: { updateMany: jest.fn(), update: jest.fn() },
    venue: { findFirst: jest.fn(), findUnique: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
    organization: { update: jest.fn() },
    planOfferPointer: { findUnique: jest.fn().mockResolvedValue(null) },
  },
}))

import { completeV2Onboarding } from '../../../src/controllers/onboarding.controller'
import * as onboardingProgressService from '../../../src/services/onboarding/onboardingProgress.service'
import * as stripeService from '../../../src/services/stripe.service'
import * as venueCreationService from '../../../src/services/onboarding/venueCreation.service'
import { resolvePlanNotificationTarget } from '../../../src/services/access/planNotification.service'
import emailService from '../../../src/services/email.service'
import prisma from '../../../src/utils/prismaClient'
import { nombresDeLosPlanes } from '../../../src/services/billing/nombresDeLosPlanes'
import * as resendService from '../../../src/services/resend.service'

const VENUE = { id: 'venue_1', slug: 'bar-test', name: 'Bar Test' }

function buildReq(body: Record<string, any> = {}): Partial<Request> {
  return {
    params: { organizationId: 'org_1' },
    body,
    authContext: { userId: 'user_1', orgId: 'org_1', venueId: '', role: 'OWNER' },
  } as any
}

function buildRes(): Partial<Response> {
  return {
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis(),
  }
}

/** Wire up the happy path: plan enabled, venue created fresh, email recipient resolved. */
function primeHappyPath(planOverrides: Record<string, any> = {}, targetOverrides: Record<string, any> = {}) {
  ;(onboardingProgressService.getV2SetupDataForCompletion as jest.Mock).mockResolvedValue({
    // El alta sólo se puede terminar con el consentimiento firmado (spec 2026-09-17 § 3.7),
    // así que la base de estas pruebas —que miden el CORREO, no el candado legal— lo trae puesto.
    // El candado tiene sus propias pruebas en `completeV2.launchGates.test.ts`.
    progress: { v2SetupData: {}, termsAcceptedAt: new Date('2026-09-17T00:00:00Z'), planActivationStatus: 'NONE' },
    businessInfo: { businessName: 'Bar Test' },
    bankInfo: null,
    identityInfo: null,
    entityInfo: null,
  })
  ;(onboardingProgressService.parseV2Plan as jest.Mock).mockReturnValue({
    tier: 'PRO',
    paymentMethodId: 'pm_1',
    interval: 'monthly',
    payNow: false,
    acceptedAt: null,
    ...planOverrides,
  })
  ;(prisma.onboardingProgress.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
  ;(prisma.venue.findFirst as jest.Mock).mockResolvedValue(null) // no provisional venue → create path
  ;(venueCreationService.createVenueFromOnboarding as jest.Mock).mockResolvedValue({
    venue: VENUE,
    kycStatus: 'NOT_SUBMITTED',
    emailSent: false,
  })
  ;(prisma.venue.update as jest.Mock).mockResolvedValue(VENUE)
  ;(prisma.venue.findUnique as jest.Mock).mockResolvedValue({ ...VENUE, email: 'bar@test.com', timezone: 'America/Tijuana' })
  ;(prisma.organization.update as jest.Mock).mockResolvedValue({})
  ;(resolvePlanNotificationTarget as jest.Mock).mockResolvedValue({
    email: 'bar@test.com',
    locale: 'es',
    venueName: 'Bar Test',
    ownerName: null,
    ...targetOverrides,
  })
}

/** El correo sale SIN bloquear la respuesta del alta (como en `activatePlan`): se le da tiempo antes de revisarlo. */
const vaciarCorreo = async () => {
  for (let i = 0; i < 10; i++) await new Promise(r => setImmediate(r))
}

describe('completeV2Onboarding — plan confirmation email + venue.language', () => {
  const ORIGINAL_FLAG = process.env.ENABLE_VENUE_BASE_SUBSCRIPTION

  beforeEach(() => {
    jest.clearAllMocks()
    ;(prisma.$transaction as jest.Mock).mockImplementation(async fn => fn(prisma))
    ;(prisma.$queryRaw as jest.Mock).mockResolvedValue([])
    ;(prisma.hybridPurchase.findFirst as jest.Mock).mockResolvedValue(null)
    process.env.ENABLE_VENUE_BASE_SUBSCRIPTION = 'true'
  })

  it('rechecks pending hybrid acceptance after the shared completion lock is acquired', async () => {
    primeHappyPath({ tier: 'FREE', paymentMethodId: null })
    let release!: () => void, entered!: () => void
    const blocked = new Promise<void>(resolve => {
      release = resolve
    })
    const acquired = new Promise<void>(resolve => {
      entered = resolve
    })
    ;(prisma.$queryRaw as jest.Mock).mockImplementation(async () => {
      entered()
      await blocked
      return []
    })
    const next = jest.fn()
    const completion = completeV2Onboarding(buildReq() as Request, buildRes() as Response, next)
    try {
      await Promise.race([completion, acquired])
      expect(prisma.$queryRaw).toHaveBeenCalled()
      expect(prisma.onboardingProgress.updateMany).not.toHaveBeenCalled()
      // Acceptance commits while completion is waiting for the same organization row.
      ;(prisma.hybridPurchase.findFirst as jest.Mock).mockResolvedValue({ id: 'accepted-in-other-tab' })
    } finally {
      release()
    }
    await completion
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ code: 'HYBRID_ACTIVATION_PENDING' }))
    expect(prisma.onboardingProgress.updateMany).not.toHaveBeenCalled()
  })

  afterAll(() => {
    if (ORIGINAL_FLAG === undefined) delete process.env.ENABLE_VENUE_BASE_SUBSCRIPTION
    else process.env.ENABLE_VENUE_BASE_SUBSCRIPTION = ORIGINAL_FLAG
  })

  // ---------------------------------------------------------------------------
  // NEW FEATURE: confirmation email
  // ---------------------------------------------------------------------------

  it('sends the confirmation email with payNow/interval derived from planData (trial monthly)', async () => {
    primeHappyPath({ payNow: false, interval: 'monthly' })
    const next: NextFunction = jest.fn()
    const res = buildRes()

    await completeV2Onboarding(buildReq({ language: 'es' }) as Request, res as Response, next)

    await vaciarCorreo()

    expect(emailService.sendPlanConfirmationEmail).toHaveBeenCalledTimes(1)
    const [recipient, data] = (emailService.sendPlanConfirmationEmail as jest.Mock).mock.calls[0]
    expect(recipient).toBe('bar@test.com')
    expect(data).toMatchObject({
      locale: 'es',
      venueName: 'Bar Test',
      payNow: false,
      interval: 'monthly',
      firstChargeAmountCents: 115884, // monthly IVA-inclusive
    })
    // trial → no intro amount
    expect(data.introAmountCents).toBeUndefined()
    expect(data.billingPortalUrl).toContain('/venues/bar-test/settings/billing/subscriptions')
    expect(res.status).toHaveBeenCalledWith(201)
    expect(next).not.toHaveBeenCalled()
  })

  it('B4: con la v2 «Plus» y una suscripción de 14 días, el correo dice Plus y trae trialDays 14 (de Stripe, no de lo vigente)', async () => {
    primeHappyPath({ payNow: false, interval: 'monthly' })
    ;(nombresDeLosPlanes as jest.Mock).mockResolvedValueOnce({ FREE: 'Gratis', PRO: 'Plus', PREMIUM: 'Premium' })
    ;(stripeService.retrievePlanSubscription as jest.Mock).mockResolvedValueOnce({
      currentPeriodEnd: new Date('2026-11-20T18:00:00Z'),
      trialDays: 14,
    })
    await completeV2Onboarding(buildReq({ language: 'es' }) as Request, buildRes() as Response, jest.fn())
    await vaciarCorreo()
    const [, data] = (emailService.sendPlanConfirmationEmail as jest.Mock).mock.calls[0]
    expect(data).toMatchObject({ planName: 'Plus', trialDays: 14 })
  })

  it('sin versión (sin trialDays de Stripe) el correo no trae trialDays y el plan es Pro', async () => {
    primeHappyPath({ payNow: false, interval: 'monthly' })
    await completeV2Onboarding(buildReq({ language: 'es' }) as Request, buildRes() as Response, jest.fn())
    await vaciarCorreo()
    const [, data] = (emailService.sendPlanConfirmationEmail as jest.Mock).mock.calls[0]
    expect(data.planName).toBe('Pro')
    expect(data).not.toHaveProperty('trialDays')
  })

  it('🔴 la fecha del primer cobro es la de Stripe y va con la zona del negocio (no «hoy + 30 días»; 20-oct)', async () => {
    primeHappyPath({ payNow: true, interval: 'monthly' })

    await completeV2Onboarding(buildReq({ language: 'es' }) as Request, buildRes() as Response, jest.fn() as NextFunction)

    await vaciarCorreo()

    expect(stripeService.retrievePlanSubscription).toHaveBeenCalledWith('sub_123')
    const [, data] = (emailService.sendPlanConfirmationEmail as jest.Mock).mock.calls[0]
    expect(data.firstChargeDate).toEqual(new Date('2026-11-20T18:00:00Z'))
    expect(data.timeZone).toBe('America/Tijuana')
  })

  it('🔴 el alta responde sin esperar a Stripe: leer la fecha para el correo nunca la retrasa (Codex r3)', async () => {
    primeHappyPath({ payNow: true, interval: 'monthly' })
    ;(stripeService.retrievePlanSubscription as jest.Mock).mockReturnValueOnce(new Promise(() => {})) // Stripe nunca contesta
    const res = buildRes()

    await completeV2Onboarding(buildReq({ language: 'es' }) as Request, res as Response, jest.fn() as NextFunction)

    expect(res.status).toHaveBeenCalledWith(201)
  })

  it('🔴 si Stripe no da la fecha del cobro, no se manda el correo con una fecha inventada (y el alta termina igual)', async () => {
    primeHappyPath({ payNow: false, interval: 'monthly' })
    ;(stripeService.retrievePlanSubscription as jest.Mock).mockResolvedValueOnce({ currentPeriodEnd: null })
    const res = buildRes()

    await completeV2Onboarding(buildReq({ language: 'es' }) as Request, res as Response, jest.fn() as NextFunction)

    await vaciarCorreo()

    expect(emailService.sendPlanConfirmationEmail).not.toHaveBeenCalled()
    expect(res.status).toHaveBeenCalledWith(201)
  })

  it('derives interval=annual + grossCents accordingly, no intro for annual', async () => {
    primeHappyPath({ payNow: true, interval: 'annual' })
    const next: NextFunction = jest.fn()
    const res = buildRes()

    await completeV2Onboarding(buildReq({ language: 'en' }) as Request, res as Response, next)

    await vaciarCorreo()

    const [, data] = (emailService.sendPlanConfirmationEmail as jest.Mock).mock.calls[0]
    expect(data).toMatchObject({ payNow: true, interval: 'annual', firstChargeAmountCents: 1158840 })
    expect(data.introAmountCents).toBeUndefined() // intro only for pay-now monthly
  })

  it('includes introAmountCents for pay-now monthly', async () => {
    primeHappyPath({ payNow: true, interval: 'monthly' })
    const next: NextFunction = jest.fn()
    const res = buildRes()

    await completeV2Onboarding(buildReq({ language: 'es' }) as Request, res as Response, next)

    await vaciarCorreo()

    const [, data] = (emailService.sendPlanConfirmationEmail as jest.Mock).mock.calls[0]
    expect(data.introAmountCents).toBe(69484)
  })

  // ---------------------------------------------------------------------------
  // 4-tier plan step (2026-06): PREMIUM subscribes PLAN_PREMIUM, FREE skips the
  // base subscription entirely (no card, no email) and still completes.
  // ---------------------------------------------------------------------------

  it('PREMIUM: creates a PLAN_PREMIUM subscription, premium gross cents, no intro promo', async () => {
    primeHappyPath({ tier: 'PREMIUM', payNow: true, interval: 'monthly' })
    const next: NextFunction = jest.fn()
    const res = buildRes()

    await completeV2Onboarding(buildReq({ language: 'es' }) as Request, res as Response, next)

    await vaciarCorreo()

    expect(stripeService.createPlanSubscription).toHaveBeenCalledWith(
      expect.objectContaining({ tierCode: 'PLAN_PREMIUM', coupon: undefined }),
    )
    const [, data] = (emailService.sendPlanConfirmationEmail as jest.Mock).mock.calls[0]
    expect(data).toMatchObject({ planName: 'Premium', firstChargeAmountCents: 197084 })
    expect(data.introAmountCents).toBeUndefined() // $599×3 intro is PRO-monthly only
    // venue planTier persisted as PREMIUM
    const planTierUpdate = (prisma.venue.updateMany as jest.Mock).mock.calls.map(c => c[0]).find(u => u?.data?.planTier !== undefined)
    expect(planTierUpdate?.data.planTier).toBe('PREMIUM')
    // Codex b1d r9 #1: sólo en un negocio sin contratos nuevos; la condición va en la escritura.
    expect(planTierUpdate?.where).toEqual({ id: expect.any(String), conContratosNuevos: false })
    expect((prisma.venue.update as jest.Mock).mock.calls.some(c => c[0]?.data?.planTier !== undefined)).toBe(false)
    expect(res.status).toHaveBeenCalledWith(201)
  })

  it('FREE: completes without a paymentMethodId, creates no subscription and sends no email', async () => {
    primeHappyPath({ tier: 'FREE', paymentMethodId: null, payNow: false })
    const next: NextFunction = jest.fn()
    const res = buildRes()

    await completeV2Onboarding(buildReq({ language: 'es' }) as Request, res as Response, next)

    await vaciarCorreo()

    expect(stripeService.createPlanSubscription).not.toHaveBeenCalled()
    expect(emailService.sendPlanConfirmationEmail).not.toHaveBeenCalled()
    const planTierUpdate = (prisma.venue.updateMany as jest.Mock).mock.calls.map(c => c[0]).find(u => u?.data?.planTier !== undefined)
    expect(planTierUpdate).toBeUndefined() // FREE never writes planTier
    expect(res.status).toHaveBeenCalledWith(201)
    expect(next).not.toHaveBeenCalled()
  })

  it('PRO legacy payload (no tier from parse) still gates: paid tier without card rejects', async () => {
    primeHappyPath({ tier: 'PRO', paymentMethodId: null })
    const next: NextFunction = jest.fn()
    const res = buildRes()

    await completeV2Onboarding(buildReq({ language: 'es' }) as Request, res as Response, next)

    await vaciarCorreo()

    expect(next).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('método de pago') }))
    expect(stripeService.createPlanSubscription).not.toHaveBeenCalled()
  })

  it('skips the email (logger.warn) when no recipient, without throwing', async () => {
    primeHappyPath({}, { email: null })
    const next: NextFunction = jest.fn()
    const res = buildRes()

    await completeV2Onboarding(buildReq({ language: 'es' }) as Request, res as Response, next)

    await vaciarCorreo()

    expect(emailService.sendPlanConfirmationEmail).not.toHaveBeenCalled()
    // onboarding still completes
    expect(res.status).toHaveBeenCalledWith(201)
    expect(next).not.toHaveBeenCalled()
  })

  it('does NOT reject completeV2 when the email send throws (caught, non-blocking)', async () => {
    primeHappyPath()
    ;(emailService.sendPlanConfirmationEmail as jest.Mock).mockRejectedValueOnce(new Error('Resend down'))
    const next: NextFunction = jest.fn()
    const res = buildRes()

    await completeV2Onboarding(buildReq({ language: 'es' }) as Request, res as Response, next)

    await vaciarCorreo()

    // completion is unaffected by the email failure
    expect(res.status).toHaveBeenCalledWith(201)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true, venue: VENUE }))
    expect(next).not.toHaveBeenCalled()
  })

  // ---------------------------------------------------------------------------
  // NEW FEATURE: venue.language persistence (Task 11)
  // ---------------------------------------------------------------------------

  it('persists venue.language from req.body.language (en)', async () => {
    primeHappyPath()
    const next: NextFunction = jest.fn()

    await completeV2Onboarding(buildReq({ language: 'en' }) as Request, buildRes() as Response, next)

    await vaciarCorreo()

    const updateCalls = (prisma.venue.update as jest.Mock).mock.calls.map(c => c[0])
    const languageUpdate = updateCalls.find(u => u?.data?.language !== undefined)
    expect(languageUpdate).toBeDefined()
    expect(languageUpdate.where).toEqual({ id: 'venue_1' })
    expect(languageUpdate.data.language).toBe('en')
  })

  it('defaults venue.language to es when body.language is omitted', async () => {
    primeHappyPath()
    const next: NextFunction = jest.fn()

    await completeV2Onboarding(buildReq({}) as Request, buildRes() as Response, next)

    await vaciarCorreo()

    const updateCalls = (prisma.venue.update as jest.Mock).mock.calls.map(c => c[0])
    const languageUpdate = updateCalls.find(u => u?.data?.language !== undefined)
    expect(languageUpdate?.data.language).toBe('es')
  })

  it('defaults venue.language to es for an unexpected body.language value', async () => {
    primeHappyPath()
    const next: NextFunction = jest.fn()

    await completeV2Onboarding(buildReq({ language: 'fr' }) as Request, buildRes() as Response, next)

    await vaciarCorreo()

    const updateCalls = (prisma.venue.update as jest.Mock).mock.calls.map(c => c[0])
    const languageUpdate = updateCalls.find(u => u?.data?.language !== undefined)
    expect(languageUpdate?.data.language).toBe('es')
  })

  // ---------------------------------------------------------------------------
  // REGRESSION: existing behavior unaffected
  // ---------------------------------------------------------------------------

  it('does not send the confirmation email when the plan feature is disabled', async () => {
    process.env.ENABLE_VENUE_BASE_SUBSCRIPTION = 'false'
    primeHappyPath()
    // with the flag off, parseV2Plan still returns data but the plan block is skipped
    const next: NextFunction = jest.fn()
    const res = buildRes()

    await completeV2Onboarding(buildReq({ language: 'es' }) as Request, res as Response, next)

    await vaciarCorreo()

    expect(emailService.sendPlanConfirmationEmail).not.toHaveBeenCalled()
    // language is still persisted, completion still succeeds
    expect(res.status).toHaveBeenCalledWith(201)
  })
})

describe('completeV2Onboarding — bienvenida cuando el negocio ya existía (alta corta, 27-oct)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    ;(prisma.$transaction as jest.Mock).mockImplementation(async fn => fn(prisma))
    ;(prisma.$queryRaw as jest.Mock).mockResolvedValue([])
    ;(prisma.hybridPurchase.findFirst as jest.Mock).mockResolvedValue(null)
    process.env.ENABLE_VENUE_BASE_SUBSCRIPTION = 'true'
  })

  const conProvisional = (plan: Record<string, any>) => {
    primeHappyPath(plan)
    ;(prisma.venue.findFirst as jest.Mock).mockResolvedValue({ ...VENUE, status: 'ONBOARDING' })
  }

  it('termina sin plan (Gratis / Enterprise / compra híbrida): le llega la bienvenida, sin precios', async () => {
    conProvisional({ tier: 'FREE', paymentMethodId: null, payNow: false })
    const res = buildRes()
    await completeV2Onboarding(buildReq({ language: 'es' }) as Request, res as Response, jest.fn())
    await vaciarCorreo()

    expect(res.status).toHaveBeenCalledWith(201)
    expect(emailService.sendPlanConfirmationEmail).not.toHaveBeenCalled()
    expect(resendService.sendOnboardingWelcomeEmail).toHaveBeenCalledTimes(1)
    expect(resendService.sendOnboardingWelcomeEmail).toHaveBeenCalledWith(
      expect.objectContaining({ ownerEmail: 'bar@test.com', venueSlug: 'bar-test' }),
    )
  })

  it('este cierre cobró y mandó el correo del plan: no manda además la bienvenida', async () => {
    conProvisional({})
    await completeV2Onboarding(buildReq({ language: 'es' }) as Request, buildRes() as Response, jest.fn())
    await vaciarCorreo()

    expect(emailService.sendPlanConfirmationEmail).toHaveBeenCalledTimes(1)
    expect(resendService.sendOnboardingWelcomeEmail).not.toHaveBeenCalled()
  })

  it('el banco rechazó la tarjeta y termina en Gratis: le llega la bienvenida (Codex r2)', async () => {
    conProvisional({})
    ;(stripeService.createPlanSubscription as jest.Mock).mockRejectedValueOnce(
      Object.assign(new Error('Your card was declined.'), { type: 'StripeCardError', code: 'card_declined' }),
    )
    const res = buildRes()
    await completeV2Onboarding(buildReq({ language: 'es' }) as Request, res as Response, jest.fn())
    await vaciarCorreo()

    expect(emailService.sendPlanConfirmationEmail).not.toHaveBeenCalled()
    expect(resendService.sendOnboardingWelcomeEmail).toHaveBeenCalledTimes(1)
  })
})
