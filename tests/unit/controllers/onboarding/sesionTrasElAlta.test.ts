/**
 * Al terminar el alta, la sesión se reemite con la sucursal REAL (monitor de producción, 19-oct).
 *
 * El alta emite el token del panel con `venueId = 'pending'` (signup.service.ts) y la cookie dura 24 h. Terminar
 * el alta creaba la sucursal pero NO reemitía la cookie: todo lo que toma la sucursal sólo del token
 * (`/dashboard/tokens/status`, `/google-calendar/oauth/init`…) contestaba 500 durante un día entero. FriedBros
 * (cliente real) se llevó 5×500 en su primera hora.
 *
 * La regla: terminar el alta (V2 y V1, también la respuesta «ya estaba terminada») reemite la sesión EXACTAMENTE
 * como el cambio de sucursal: `switchVenueForStaff` (misma verificación de acceso, mismos tokens) y las mismas
 * cookies. Nunca bloquea el alta, y nunca se hace a nombre de alguien a quien un superadmin está suplantando.
 */

import { Request, Response, NextFunction } from 'express'

jest.mock('../../../../src/services/onboarding/onboardingProgress.service', () => ({
  __esModule: true,
  getV2SetupDataForCompletion: jest.fn(),
  parseV2Plan: jest.fn(),
  getOnboardingProgress: jest.fn(),
}))

jest.mock('../../../../src/services/onboarding/venueCreation.service', () => ({
  __esModule: true,
  createVenueFromOnboarding: jest.fn(),
  applyBusinessInfoToVenue: jest.fn(),
}))

jest.mock('../../../../src/services/onboarding/ensureVenue.service', () => ({
  __esModule: true,
  ensureVenueForOnboarding: jest.fn(),
}))

jest.mock('../../../../src/services/onboarding/signup.service', () => ({ __esModule: true }))
jest.mock('../../../../src/services/onboarding/testPaymentLink.service', () => ({ __esModule: true }))

jest.mock('../../../../src/services/billing/precioDelPlan', () => ({
  resolverPrecioDelPlan: jest.fn().mockResolvedValue({ priceId: 'price_x', unitAmount: 0 }),
  // Codex b2-code r5 A: el `catch` del alta larga pregunta `instanceof LecturaDeLaOfertaFallida`; aquí ninguna lectura falla.
  LecturaDeLaOfertaFallida: class LecturaDeLaOfertaFallida extends Error {},
}))
jest.mock('../../../../src/services/stripe.service', () => ({
  __esModule: true,
  createOnboardingSetupIntent: jest.fn(),
  createPlanSetupIntent: jest.fn(),
  createPlanSubscription: jest.fn(),
  getOrCreateStripeCustomer: jest.fn(),
}))

jest.mock('../../../../src/services/access/planNotification.service', () => ({
  __esModule: true,
  resolvePlanNotificationTarget: jest.fn().mockResolvedValue(null),
}))

jest.mock('../../../../src/services/email.service', () => ({
  __esModule: true,
  default: { sendPlanConfirmationEmail: jest.fn() },
}))

// La pieza que se reusa del cambio de sucursal: verifica el acceso y emite los tokens.
jest.mock('../../../../src/services/dashboard/auth.service', () => ({
  __esModule: true,
  switchVenueForStaff: jest.fn(),
}))

// El corte de sesiones se lee de VERDAD (`passwordChangeGuard` real sobre `prisma.staff`); sólo se espía el cierre
// de la sesión nueva.
jest.mock('../../../../src/services/auth/session.service', () => ({
  __esModule: true,
  ...jest.requireActual('../../../../src/services/auth/session.service'),
  revokeSession: jest.fn(),
}))
jest.mock('../../../../src/services/auth/sessionCache', () => ({
  __esModule: true,
  ...jest.requireActual('../../../../src/services/auth/sessionCache'),
  invalidateSession: jest.fn(),
}))

jest.mock('../../../../src/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() },
}))

jest.mock('../../../../src/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    $transaction: jest.fn(),
    $queryRaw: jest.fn().mockResolvedValue([]),
    hybridPurchase: { findFirst: jest.fn().mockResolvedValue(null) },
    onboardingProgress: { updateMany: jest.fn(), update: jest.fn(), findUnique: jest.fn() },
    venue: { findFirst: jest.fn(), findUnique: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
    organization: { update: jest.fn(), findUnique: jest.fn() },
    staff: { findUnique: jest.fn() },
  },
}))

import { completeOnboarding, completeV2Onboarding } from '../../../../src/controllers/onboarding.controller'
import * as onboardingProgressService from '../../../../src/services/onboarding/onboardingProgress.service'
import * as venueCreationService from '../../../../src/services/onboarding/venueCreation.service'
import * as authService from '../../../../src/services/dashboard/auth.service'
import prisma from '../../../../src/utils/prismaClient'
import { revokeSession } from '../../../../src/services/auth/session.service'
import { invalidateSession } from '../../../../src/services/auth/sessionCache'

const VENUE = { id: 'venue_real', slug: 'friedbros', name: 'FriedBros', status: 'ACTIVE' }

// Cuándo se emitió el token del alta (lo pone el middleware desde `emitidoMs`/`iat`).
const EMITIDO = Date.parse('2026-10-19T10:00:00Z')

const buildReq = (authContext: Record<string, unknown> = {}): Partial<Request> =>
  ({
    params: { organizationId: 'org_1' },
    body: {},
    authContext: { userId: 'user_1', orgId: 'org_1', venueId: 'pending', role: 'OWNER', emitidoMs: EMITIDO, ...authContext },
  }) as any

/** El corte de sesiones del staff, como lo guarda la base. */
const corteEn = (sessionsRevokedAt: Date | null) =>
  (prisma.staff.findUnique as jest.Mock).mockResolvedValue({ lastPasswordReset: null, sessionsRevokedAt })

const buildRes = () => ({
  status: jest.fn().mockReturnThis(),
  json: jest.fn().mockReturnThis(),
  cookie: jest.fn().mockReturnThis(),
})

const cookie = (res: ReturnType<typeof buildRes>, name: string) => res.cookie.mock.calls.find(c => c[0] === name)

const DIA_MS = 24 * 60 * 60 * 1000

describe('terminar el alta reemite la sesión con la sucursal real', () => {
  const ORIGINAL_FLAG = process.env.ENABLE_VENUE_BASE_SUBSCRIPTION

  beforeEach(() => {
    jest.clearAllMocks()
    ;(prisma.$transaction as jest.Mock).mockImplementation(async fn => fn(prisma))
    process.env.ENABLE_VENUE_BASE_SUBSCRIPTION = 'false' // sin cobro: esta suite mide la sesión
    ;(onboardingProgressService.getV2SetupDataForCompletion as jest.Mock).mockResolvedValue({
      progress: { v2SetupData: {}, termsAcceptedAt: new Date('2026-10-18T00:00:00Z'), planActivationStatus: 'NONE' },
      businessInfo: { name: 'FriedBros' },
      bankInfo: null,
      identityInfo: null,
      entityInfo: null,
    })
    ;(onboardingProgressService.parseV2Plan as jest.Mock).mockReturnValue(null)
    ;(prisma.onboardingProgress.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    ;(prisma.venue.findFirst as jest.Mock).mockResolvedValue(null) // camino que crea la sucursal
    ;(prisma.venue.update as jest.Mock).mockResolvedValue(VENUE)
    ;(venueCreationService.createVenueFromOnboarding as jest.Mock).mockResolvedValue({
      venue: VENUE,
      kycStatus: 'NOT_SUBMITTED',
      emailSent: false,
      categoriesCreated: 0,
      productsCreated: 0,
      demoDataSeeded: false,
    })
    ;(authService.switchVenueForStaff as jest.Mock).mockResolvedValue({
      accessToken: 'access-real',
      refreshToken: 'refresh-real',
      sessionId: 'ses_nueva',
    })
    corteEn(null)
  })

  afterAll(() => {
    if (ORIGINAL_FLAG === undefined) delete process.env.ENABLE_VENUE_BASE_SUBSCRIPTION
    else process.env.ENABLE_VENUE_BASE_SUBSCRIPTION = ORIGINAL_FLAG
  })

  it('V2: pone la cookie nueva con la sucursal creada, igual que el cambio de sucursal', async () => {
    const res = buildRes()
    const next = jest.fn()
    await completeV2Onboarding(buildReq() as Request, res as unknown as Response, next as NextFunction)

    expect(next).not.toHaveBeenCalled()
    // La verificación de acceso y los tokens son los del cambio de sucursal, con la sucursal REAL.
    expect(authService.switchVenueForStaff).toHaveBeenCalledWith('user_1', 'org_1', 'venue_real')
    expect(cookie(res, 'accessToken')).toEqual([
      'accessToken',
      'access-real',
      expect.objectContaining({ httpOnly: true, path: '/', maxAge: DIA_MS }),
    ])
    expect(cookie(res, 'refreshToken')).toEqual([
      'refreshToken',
      'refresh-real',
      expect.objectContaining({ httpOnly: true, path: '/', maxAge: 7 * DIA_MS }),
    ])
    // La respuesta no cambia (sólo se agregan cookies).
    expect(res.status).toHaveBeenCalledWith(201)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true, venue: VENUE }))
  })

  it('V2 «ya estaba terminada» (reintento): también reemite con la sucursal existente', async () => {
    ;(prisma.onboardingProgress.updateMany as jest.Mock).mockResolvedValue({ count: 0 })
    ;(prisma.onboardingProgress.findUnique as jest.Mock).mockResolvedValue({
      completedAt: new Date(),
      organization: { onboardingCompletedAt: new Date() },
    })
    ;(prisma.venue.findFirst as jest.Mock).mockResolvedValue(VENUE)

    const res = buildRes()
    await completeV2Onboarding(buildReq() as Request, res as unknown as Response, jest.fn() as NextFunction)

    expect(res.status).toHaveBeenCalledWith(200)
    expect(authService.switchVenueForStaff).toHaveBeenCalledWith('user_1', 'org_1', 'venue_real')
    expect(cookie(res, 'accessToken')?.[1]).toBe('access-real')
  })

  // Codex D2 código r4 #3: el barrido cerró el alta pagada con su compra mientras «Todo listo» seguía abierta; «Entrar a Avoqado»
  // la encuentra terminada y guarda el idioma de la pantalla (el barrido no lo sabe). Sin idioma en la petición, no toca nada.
  it('🔴 «ya estaba terminada» con inglés: lo guarda sólo sobre el español de fábrica; con español o sin idioma, no escribe', async () => {
    ;(prisma.onboardingProgress.updateMany as jest.Mock).mockResolvedValue({ count: 0 })
    ;(prisma.onboardingProgress.findUnique as jest.Mock).mockResolvedValue({
      completedAt: new Date(),
      organization: { onboardingCompletedAt: new Date() },
    })
    ;(prisma.venue.findFirst as jest.Mock).mockResolvedValue(VENUE)
    ;(prisma.venue.updateMany as jest.Mock).mockClear()

    const conIdioma = { ...buildReq(), body: { language: 'en' } }
    await completeV2Onboarding(conIdioma as Request, buildRes() as unknown as Response, jest.fn() as NextFunction)
    // Codex D2 código r5 #2: nunca pisa un idioma ya elegido (otra pestaña en español no regresa un alta hecha en inglés).
    expect(prisma.venue.updateMany).toHaveBeenCalledWith({ where: { id: VENUE.id, language: 'es' }, data: { language: 'en' } })
    expect(prisma.venue.findFirst).toHaveBeenCalledWith(expect.objectContaining({ orderBy: { createdAt: 'asc' } }))
    ;(prisma.venue.updateMany as jest.Mock).mockClear()
    const enEspanol = { ...buildReq(), body: { language: 'es' } }
    await completeV2Onboarding(enEspanol as Request, buildRes() as unknown as Response, jest.fn() as NextFunction)
    await completeV2Onboarding(buildReq() as Request, buildRes() as unknown as Response, jest.fn() as NextFunction)
    expect(prisma.venue.updateMany).not.toHaveBeenCalled()
  })

  // Planes libres D2-0 (Codex D2 plan r1 #1): la prueba sin tarjeta termina el alta en su transacción y no guarda el paso del plan;
  // «Entrar a Avoqado» la reconoce terminada ANTES de pedir el plan, y renueva la sesión con su sucursal.
  describe('alta ya terminada por la prueba sin tarjeta (con el paso del plan obligatorio)', () => {
    beforeEach(() => {
      process.env.ENABLE_VENUE_BASE_SUBSCRIPTION = 'true'
      ;(onboardingProgressService.getV2SetupDataForCompletion as jest.Mock).mockResolvedValue({
        progress: {
          v2SetupData: {},
          completedAt: new Date('2026-12-20T10:00:00Z'),
          termsAcceptedAt: new Date('2026-12-20T09:00:00Z'),
          planActivationStatus: 'NONE',
        },
        businessInfo: { name: 'FriedBros' },
        bankInfo: null,
        identityInfo: null,
        entityInfo: null,
      })
      ;(prisma.venue.findFirst as jest.Mock).mockResolvedValue(VENUE)
    })

    it('🔴 terminada (organización marcada, sucursal abierta): 200 «ya terminada» con la sesión renovada, sin «Falta elegir tu plan»', async () => {
      ;(prisma.organization.findUnique as jest.Mock).mockResolvedValue({ onboardingCompletedAt: new Date('2026-12-20T10:00:00Z') })

      const res = buildRes()
      const next = jest.fn()
      await completeV2Onboarding(buildReq() as Request, res as unknown as Response, next as NextFunction)

      expect(next).not.toHaveBeenCalled()
      expect(res.status).toHaveBeenCalledWith(200)
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true, message: 'Setup already completed', venue: VENUE }))
      expect(authService.switchVenueForStaff).toHaveBeenCalledWith('user_1', 'org_1', 'venue_real')
      expect(prisma.onboardingProgress.updateMany).not.toHaveBeenCalled()
    })

    // Codex D2 código r5 #1: el barrido cerró el alta antes de que el navegador guardara el paso del plan (la dueña volvió después).
    it('🔴 terminada sin el paso del plan, con inglés: guarda el idioma sobre el español de fábrica', async () => {
      ;(prisma.organization.findUnique as jest.Mock).mockResolvedValue({ onboardingCompletedAt: new Date('2026-12-20T10:00:00Z') })
      ;(prisma.venue.updateMany as jest.Mock).mockClear()

      const res = buildRes()
      const req = { ...buildReq(), body: { language: 'en' } }
      await completeV2Onboarding(req as Request, res as unknown as Response, jest.fn() as NextFunction)

      expect(res.status).toHaveBeenCalledWith(200)
      expect(prisma.venue.updateMany).toHaveBeenCalledWith({ where: { id: VENUE.id, language: 'es' }, data: { language: 'en' } })
    })

    it('regresión: sin la marca de la organización no se da por terminada (sigue pidiendo el plan)', async () => {
      ;(prisma.organization.findUnique as jest.Mock).mockResolvedValue({ onboardingCompletedAt: null })

      const res = buildRes()
      const next = jest.fn()
      await completeV2Onboarding(buildReq() as Request, res as unknown as Response, next as NextFunction)

      expect(res.status).not.toHaveBeenCalled()
      expect(next).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('Falta elegir tu plan') }))
    })

    it('regresión: sin terminar y sin plan sigue en «Falta elegir tu plan»', async () => {
      ;(onboardingProgressService.getV2SetupDataForCompletion as jest.Mock).mockResolvedValue({
        progress: { v2SetupData: {}, completedAt: null, termsAcceptedAt: new Date(), planActivationStatus: 'NONE' },
        businessInfo: { name: 'FriedBros' },
        bankInfo: null,
        identityInfo: null,
        entityInfo: null,
      })

      const next = jest.fn()
      await completeV2Onboarding(buildReq() as Request, buildRes() as unknown as Response, next as NextFunction)

      expect(next).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('Falta elegir tu plan') }))
      expect(prisma.organization.findUnique).not.toHaveBeenCalled()
    })
  })

  it('V1 (asistente largo): también reemite con la sucursal creada', async () => {
    ;(onboardingProgressService.getOnboardingProgress as jest.Mock).mockResolvedValue({
      step2_onboardingType: 'REAL',
      step3_businessInfo: { name: 'FriedBros' },
      planActivationStatus: 'NONE',
    })

    const res = buildRes()
    const next = jest.fn()
    await completeOnboarding(buildReq() as Request, res as unknown as Response, next as NextFunction)

    expect(next).not.toHaveBeenCalled()
    expect(res.status).toHaveBeenCalledWith(201)
    expect(authService.switchVenueForStaff).toHaveBeenCalledWith('user_1', 'org_1', 'venue_real')
    expect(cookie(res, 'accessToken')?.[1]).toBe('access-real')
  })

  it('si reemitir falla (p. ej. sin acceso), el alta termina igual y no se toca la cookie', async () => {
    ;(authService.switchVenueForStaff as jest.Mock).mockRejectedValue(new Error('No tienes acceso a este establecimiento'))

    const res = buildRes()
    const next = jest.fn()
    await completeV2Onboarding(buildReq() as Request, res as unknown as Response, next as NextFunction)

    expect(next).not.toHaveBeenCalled()
    expect(res.status).toHaveBeenCalledWith(201)
    expect(res.cookie).not.toHaveBeenCalled()
  })

  it('suplantando (superadmin): NO se emite una sesión normal a nombre de la persona suplantada', async () => {
    const res = buildRes()
    await completeV2Onboarding(buildReq({ isImpersonating: true }) as Request, res as unknown as Response, jest.fn() as NextFunction)

    expect(res.status).toHaveBeenCalledWith(201)
    expect(authService.switchVenueForStaff).not.toHaveBeenCalled()
    expect(res.cookie).not.toHaveBeenCalled()
  })

  it('V1 «ya estaba terminada» (reintento): también reemite con la sucursal existente', async () => {
    ;(onboardingProgressService.getOnboardingProgress as jest.Mock).mockResolvedValue({
      step2_onboardingType: 'REAL',
      step3_businessInfo: { name: 'FriedBros' },
      planActivationStatus: 'NONE',
    })
    ;(prisma.onboardingProgress.updateMany as jest.Mock).mockResolvedValue({ count: 0 })
    ;(prisma.onboardingProgress.findUnique as jest.Mock).mockResolvedValue({
      completedAt: new Date(),
      organization: { onboardingCompletedAt: new Date() },
    })
    ;(prisma.venue.findFirst as jest.Mock).mockResolvedValue(VENUE)

    const res = buildRes()
    await completeOnboarding(buildReq() as Request, res as unknown as Response, jest.fn() as NextFunction)

    expect(res.status).toHaveBeenCalledWith(200)
    expect(authService.switchVenueForStaff).toHaveBeenCalledWith('user_1', 'org_1', 'venue_real')
    expect(cookie(res, 'accessToken')?.[1]).toBe('access-real')
  })

  it('V2 con la sucursal provisional (el camino real de producción): reemite con ESA sucursal', async () => {
    ;(prisma.venue.findFirst as jest.Mock).mockResolvedValue({ id: 'venue_provisional', slug: 'friedbros', status: 'ONBOARDING' })
    ;(prisma.venue.update as jest.Mock).mockResolvedValue({ ...VENUE, id: 'venue_provisional' })
    ;(venueCreationService.applyBusinessInfoToVenue as jest.Mock).mockResolvedValue(undefined)

    const res = buildRes()
    const next = jest.fn()
    await completeV2Onboarding(buildReq() as Request, res as unknown as Response, next as NextFunction)

    expect(next).not.toHaveBeenCalled()
    expect(res.status).toHaveBeenCalledWith(201)
    expect(venueCreationService.createVenueFromOnboarding).not.toHaveBeenCalled()
    expect(authService.switchVenueForStaff).toHaveBeenCalledWith('user_1', 'org_1', 'venue_provisional')
    expect(cookie(res, 'accessToken')?.[1]).toBe('access-real')
  })

  it('si cerró sus sesiones después de emitirse el token del alta, se cierra la sesión nueva y no hay cookie (Codex r1)', async () => {
    corteEn(new Date(EMITIDO + 60_000)) // «cerrar todas mis sesiones» un minuto después
    ;(revokeSession as jest.Mock).mockResolvedValue(1) // esta llamada es la que cierra la fila

    const res = buildRes()
    const next = jest.fn()
    await completeV2Onboarding(buildReq() as Request, res as unknown as Response, next as NextFunction)

    expect(next).not.toHaveBeenCalled()
    expect(res.status).toHaveBeenCalledWith(201) // el alta termina igual
    expect(res.cookie).not.toHaveBeenCalled()
    expect(revokeSession).toHaveBeenCalledWith('ses_nueva', 'sessions_revoked_during_onboarding')
    expect(invalidateSession).toHaveBeenCalledWith('ses_nueva', 'sessions_revoked_during_onboarding')
  })

  it('hz:5e806e4b:D7 · si el corte ya la había cerrado (0 filas), no publica una lápida con otro motivo', async () => {
    corteEn(new Date(EMITIDO + 60_000))
    ;(revokeSession as jest.Mock).mockResolvedValue(0) // el corte («cerrar todas») ya la cerró y ya publicó la suya

    const res = buildRes()
    await completeV2Onboarding(buildReq() as Request, res as unknown as Response, jest.fn() as NextFunction)

    expect(res.status).toHaveBeenCalledWith(201)
    expect(res.cookie).not.toHaveBeenCalled()
    expect(invalidateSession).not.toHaveBeenCalled()
  })

  it('el corte que cae MIENTRAS se crea la sesión nueva también la cierra: se revisa después, no antes (Codex r2)', async () => {
    ;(authService.switchVenueForStaff as jest.Mock).mockImplementation(async () => {
      corteEn(new Date()) // otra pestaña corta justo ahora, entre la verificación de acceso y `createSession`
      return { accessToken: 'access-real', refreshToken: 'refresh-real', sessionId: 'ses_nueva' }
    })

    const res = buildRes()
    await completeV2Onboarding(buildReq() as Request, res as unknown as Response, jest.fn() as NextFunction)

    expect(res.status).toHaveBeenCalledWith(201)
    expect(res.cookie).not.toHaveBeenCalled()
    expect(revokeSession).toHaveBeenCalledWith('ses_nueva', 'sessions_revoked_during_onboarding')
  })

  it('un corte ANTERIOR al token del alta (cambió la contraseña y volvió a entrar) no impide reemitir', async () => {
    corteEn(new Date(EMITIDO - 60_000))

    const res = buildRes()
    await completeV2Onboarding(buildReq() as Request, res as unknown as Response, jest.fn() as NextFunction)

    expect(cookie(res, 'accessToken')?.[1]).toBe('access-real')
    expect(revokeSession).not.toHaveBeenCalled()
  })

  it('una sesión que ya tenía sucursal real no se mueve (reintento desde otra sucursal, superadmin sin suplantar)', async () => {
    ;(prisma.onboardingProgress.updateMany as jest.Mock).mockResolvedValue({ count: 0 })
    ;(prisma.onboardingProgress.findUnique as jest.Mock).mockResolvedValue({
      completedAt: new Date(),
      organization: { onboardingCompletedAt: new Date() },
    })
    ;(prisma.venue.findFirst as jest.Mock).mockResolvedValue(VENUE)

    const res = buildRes()
    await completeV2Onboarding(buildReq({ venueId: 'venue_otra' }) as Request, res as unknown as Response, jest.fn() as NextFunction)

    expect(res.status).toHaveBeenCalledWith(200)
    expect(authService.switchVenueForStaff).not.toHaveBeenCalled()
    expect(res.cookie).not.toHaveBeenCalled()
  })
})
