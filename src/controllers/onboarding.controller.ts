import { assertHybridOnboardingPurchase } from '@/services/launchCampaigns/hybridPurchase.service'
/**
 * Onboarding Controller
 *
 * Handles HTTP requests for the multi-step onboarding wizard.
 * This controller orchestrates venue creation for new organizations.
 */

import { Request, Response, NextFunction } from 'express'
import { z } from 'zod'
import { EntityType, VenueType } from '@prisma/client'
import * as onboardingProgressService from '../services/onboarding/onboardingProgress.service'
import * as venueCreationService from '../services/onboarding/venueCreation.service'
import { terminarAltaCobrada } from '../services/onboarding/terminarAltaCobrada'
import { renovarSesionConLaSucursal as renovarSesion } from '../services/onboarding/sesionTrasElAlta'
import { ensureVenueForOnboarding } from '../services/onboarding/ensureVenue.service'
import * as signupService from '../services/onboarding/signup.service'
import * as testPaymentLinkService from '../services/onboarding/testPaymentLink.service'
import {
  createOnboardingSetupIntent,
  createPlanSetupIntent,
  createPlanSubscription,
  versionDeFuncionesVigente,
  entregarSuscripcionDePlan,
  getOrCreateStripeCustomer,
  retrievePlanSubscription,
  suscripcionConTopeCorto,
} from '../services/stripe.service'
import { modalidadDePrueba } from '../services/billing/modalidadDePrueba'
import { LecturaDeLaOfertaFallida, resolverPrecioDelPlan } from '../services/billing/precioDelPlan'
import { autorizarObligacionNueva } from '../services/access/autorizarObligacionNueva'
import { resolvePlanNotificationTarget } from '../services/access/planNotification.service'
import * as resendService from '../services/resend.service'
import {
  LEGACY_INTRO_OFFER,
  STANDARD_PLAN_GROSS_CENTS,
  STANDARD_PLAN_NET_CENTS,
  TRIAL_DAYS,
  isLegacyIntroEligible,
} from '../services/access/planPricing.constants'
import emailService from '../services/email.service'
import { generateMenuCSVTemplate, parseMenuCSV } from '../utils/menuCsvParser'
import { validateCLABE } from '../utils/clabeValidator'
import { isAcceptedLegalVersion, isLegacyDateVersion, legalConsentState, LEGAL_VERSIONS } from '../config/legal'
import { buildLaunchOfferView } from '../services/launchCampaigns/launchOfferMath'
import { toOfferRow } from '../services/launchCampaigns/launchCampaign.service'
import { PLAN_ACTIVATION_STATUS } from '../services/launchCampaigns/launchCampaignEnums'
import { standardPlanQuote } from '../services/access/planPricing.constants'
import { MENSAJE_PLAN_NO_CONFIGURADO, versionQueCobra, type OfertaVigente } from '../services/billing/planOffer'
import { ID_DE_PLAN, ligaDeLaPeticion, planDePagoDe } from '../services/billing/planOfferV2'
import { empezarPruebaLocal } from '../services/planesLibres/pruebaLocal.service'
import { ofertaCambio } from '../services/billing/opcionesDeCompra'
import { basicoDeLaBienvenida } from '../services/billing/avisosDelBasico'
import { nombresDeLosPlanes } from '../services/billing/nombresDeLosPlanes'
import {
  avisoDeLaPruebaSinTarjeta,
  clienteDeStripeVivo,
  tarjetaQueCobraria,
  type TarjetaVisible,
} from '../services/billing/tarjetaQueCobraria'
import { cotizarOferta, type OfertaDelAlta } from '../services/billing/cotizacionDeLaOferta'
import * as planActivationService from '../services/onboarding/planActivation.service'
import * as launchCampaignService from '../services/launchCampaigns/launchCampaign.service'
import { claimLaunchCampaign } from '../services/launchCampaigns/launchCampaignClaim.service'
import { LANDING_SLUG_RE } from '../services/launchCampaigns/launchCampaign.schema'
import { optionalLaunchCampaignCode, utmSchema } from '../schemas/acquisition.schema'
import logger from '../config/logger'
import AppError, { BadRequestError, ConflictError, NotFoundError } from '../errors/AppError'
import prisma from '../utils/prismaClient'
import { billingPageUrl } from '@/utils/dashboardLinks'
import { PLANES_LIBRES_LISTOS } from '@/services/billing/planesLibresListos'
import { estadoDelPlan } from '@/services/planesLibres/planQueManda'
import { validateRequest } from '../middlewares/validation'
import { ipDelCliente } from '@/utils/clientIp'

/**
 * POST /api/v1/onboarding/signup
 *
 * Creates a new user account with organization
 */
export async function signup(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    // La IP se toma del request, nunca del cuerpo: es la evidencia de DÓNDE se aceptaron los
    // términos, y un cliente que la mandara podría escribir cualquier cosa.
    const result = await signupService.signupUser({ ...req.body, ipAddress: ipDelCliente(req) })

    // FAANG Pattern (Approach B): Do NOT set cookies on signup
    // User must verify email first before getting authenticated
    // This prevents bot accounts and ensures email validity
    // Cookies will be set after successful email verification

    logger.info(`New user signup (pending verification): ${result.staff.email}, org: ${result.organization.name}`)

    res.status(201).json({
      success: true,
      message: 'Account created successfully. Please verify your email to continue.',
      staff: result.staff,
      organization: result.organization,
    })
  } catch (error) {
    logger.error('Error during signup:', error)
    next(error)
  }
}

/**
 * POST /api/v1/onboarding/verify-email
 *
 * Verifies user email with 6-digit PIN code and auto-login
 * FAANG Pattern (Approach B): Tokens are generated ONLY after email verification
 */
export async function verifyEmail(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { email, verificationCode } = req.body

    if (!email || !verificationCode) {
      throw new BadRequestError('Email and verification code are required')
    }

    // Verify email and get tokens for auto-login
    const result = await signupService.verifyEmailCode(email, verificationCode)

    // Cookie maxAge must match JWT expiration (24h default for onboarding)
    const accessTokenMaxAge = 24 * 60 * 60 * 1000 // 24 hours
    const refreshTokenMaxAge = 7 * 24 * 60 * 60 * 1000 // 7 days

    // Set auth cookies after successful verification (auto-login)
    res.cookie('accessToken', result.accessToken, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production' || process.env.NODE_ENV === 'staging',
      sameSite: process.env.NODE_ENV === 'production' || process.env.NODE_ENV === 'staging' ? 'none' : 'lax',
      maxAge: accessTokenMaxAge,
      path: '/',
    })

    res.cookie('refreshToken', result.refreshToken, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production' || process.env.NODE_ENV === 'staging',
      sameSite: process.env.NODE_ENV === 'production' || process.env.NODE_ENV === 'staging' ? 'none' : 'lax',
      maxAge: refreshTokenMaxAge,
      path: '/',
    })

    logger.info(`Email verified and user auto-logged in: ${email}`)

    res.status(200).json({
      success: true,
      message: 'Email verified successfully. You are now logged in.',
      emailVerified: result.emailVerified,
    })
  } catch (error) {
    logger.error('Error during email verification:', error)
    next(error)
  }
}

/**
 * POST /api/v1/onboarding/resend-verification
 *
 * Resends verification code to user's email
 */
export async function resendVerification(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { email } = req.body

    if (!email) {
      throw new BadRequestError('Email is required')
    }

    const result = await signupService.resendVerificationCode(email)

    logger.info(`Verification code resent successfully to: ${email}`)

    res.status(200).json({
      success: true,
      message: result.message,
    })
  } catch (error) {
    logger.error('Error resending verification code:', error)
    next(error)
  }
}

/**
 * GET /api/v1/onboarding/email-status
 *
 * Checks if an email exists and is verified (public endpoint)
 */
export async function getEmailStatus(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { email } = req.query

    if (!email || typeof email !== 'string') {
      throw new BadRequestError('Email is required')
    }

    const result = await signupService.checkEmailVerificationStatus(email)

    res.status(200).json({
      emailExists: result.emailExists,
      emailVerified: result.emailVerified,
    })
  } catch (error) {
    logger.error('Error checking email status:', error)
    next(error)
  }
}

/**
 * POST /api/v1/onboarding/organizations/:organizationId/start
 *
 * Initializes onboarding progress for an organization
 */
export async function startOnboarding(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { organizationId } = req.params

    const progress = await onboardingProgressService.getOrCreateOnboardingProgress(organizationId)

    logger.info(`Onboarding started for organization: ${organizationId}`)

    res.status(200).json({
      message: 'Onboarding initialized successfully',
      progress: {
        id: progress.id,
        currentStep: progress.currentStep,
        completedSteps: progress.completedSteps,
        startedAt: progress.startedAt,
      },
    })
  } catch (error) {
    logger.error('Error starting onboarding:', error)
    next(error)
  }
}

/** `planQuote` de hoy (sin versión del editor), idéntico al de siempre. */
function planQuoteDeHoy(quote: ReturnType<typeof standardPlanQuote>) {
  return {
    currency: 'MXN' as const,
    ivaIncluded: true as const,
    trialDays: TRIAL_DAYS,
    tiers: {
      PRO: {
        monthlyCents: quote.grossCents.PRO.monthly,
        annualCents: quote.grossCents.PRO.annual,
        monthlyNetCents: STANDARD_PLAN_NET_CENTS.PRO.monthly,
        annualNetCents: STANDARD_PLAN_NET_CENTS.PRO.annual,
        intro: {
          monthlyCents: LEGACY_INTRO_OFFER.introMonthlyCents,
          months: LEGACY_INTRO_OFFER.months,
          interval: LEGACY_INTRO_OFFER.interval,
          requiresPayNow: true as const,
        },
      },
      PREMIUM: {
        monthlyCents: quote.grossCents.PREMIUM.monthly,
        annualCents: quote.grossCents.PREMIUM.annual,
        monthlyNetCents: STANDARD_PLAN_NET_CENTS.PREMIUM.monthly,
        annualNetCents: STANDARD_PLAN_NET_CENTS.PREMIUM.annual,
        intro: null,
      },
    },
  }
}

/** `planQuote` con la versión del editor: las llaves de siempre salen de la vigente y se suma `oferta`. */
function planQuoteDeLaVersion(vigente: OfertaVigente, oferta: OfertaDelAlta) {
  const pro = planDePagoDe(vigente.definition, 'PRO')
  const premium = planDePagoDe(vigente.definition, 'PREMIUM')
  return {
    currency: 'MXN' as const,
    ivaIncluded: true as const,
    trialDays: pro.trialDays,
    tiers: {
      PRO: {
        monthlyCents: pro.monthly.grossCents,
        annualCents: pro.annual.grossCents,
        monthlyNetCents: pro.monthly.netCents,
        annualNetCents: pro.annual.netCents,
        intro: null,
      },
      PREMIUM: {
        monthlyCents: premium.monthly.grossCents,
        annualCents: premium.annual.grossCents,
        monthlyNetCents: premium.monthly.netCents,
        annualNetCents: premium.annual.netCents,
        intro: null,
      },
    },
    oferta,
  }
}

/**
 * GET /api/v1/onboarding/organizations/:organizationId/progress
 *
 * Retrieves current onboarding progress
 */
export async function getOnboardingProgress(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { organizationId } = req.params

    const progress = await onboardingProgressService.getOnboardingProgress(organizationId)

    if (!progress) {
      throw new NotFoundError('Onboarding progress not found for this organization')
    }

    const completionPercentage = await onboardingProgressService.getOnboardingCompletionPercentage(organizationId)
    const paymentProviders = onboardingProgressService.parseV2Step8(progress.v2SetupData)

    // Ensure a "provisional" venue exists so Steps 8 (payment providers) and
    // 9 (TPV purchase) have a real venueId to call APIs against. Idempotent:
    // returns the existing venue if any, otherwise creates one with
    // status=ONBOARDING using the wizard data captured so far. Returns null
    // when the user hasn't filled enough data yet (e.g. pre-businessName).
    // Spec: docs/superpowers/specs/2026-05-29-onboarding-tpv-purchase-design.md
    // This route is NOT token-authenticated, so req.authContext may be absent.
    // Pass staffId when available; otherwise ensureVenueForOnboarding resolves
    // the org's primary OWNER itself for the StaffVenue link.
    const authContext = (req as any).authContext
    const staffId = authContext?.userId
    const venue = await ensureVenueForOnboarding(organizationId, staffId).catch(err => {
      // Never let venue-ensure break the progress endpoint — if we can't
      // create one, the wizard just won't show Steps 8/9. Log and continue.
      logger.warn('ensureVenueForOnboarding failed; omitting venueId', {
        organizationId,
        error: err instanceof Error ? err.message : String(err),
      })
      return null
    })

    // Optional Step 9 (TPV purchase) — gated by env flag. When the flag is
    // off the field is omitted entirely so the frontend behaves as if the step
    // doesn't exist. Spec: 2026-05-29-onboarding-tpv-purchase-design.md.
    const tpvPurchase =
      process.env.ENABLE_ONBOARDING_TPV_PURCHASE === 'true'
        ? await onboardingProgressService.resolveTpvPurchaseForOnboarding(organizationId)
        : undefined

    // Lanzamiento con campañas ligeras (spec § 4.5). Todo ADITIVO: un dashboard viejo ignora
    // estas llaves y se comporta exactamente igual que antes.
    //
    // 🔴 La oferta se arma desde el RECLAMO guardado en el servidor, nunca de lo que mande el
    // cliente: el `expectedFirstChargeCents` que el dashboard manda al pagar es evidencia de lo
    // que la persona vio, no el precio con el que se cobra.
    const campaign = progress.launchCampaignId ? await prisma.launchCampaign.findUnique({ where: { id: progress.launchCampaignId } }) : null
    const launchOffer = campaign ? buildLaunchOfferView(toOfferRow(campaign as never), new Date(), await nombresDeLosPlanes()) : null
    const quote = standardPlanQuote()
    // Planes editables (B2): con una versión del editor, la cotización sale de ella y trae un comprobante por plan y periodicidad.
    // 🔴 Leer la oferta nunca tumba una lectura de hoy: si falla (p. ej. una definición que no pasa el esquema), `planQuote` es el de hoy.
    let planQuote: ReturnType<typeof planQuoteDeHoy> | ReturnType<typeof planQuoteDeLaVersion> = planQuoteDeHoy(quote)
    try {
      const versionDelEditor = await versionQueCobra()
      // A7: la liga de un plan OCULTO sólo viaja a la cotización, que la revisa y la firma en el comprobante. Manda la `?liga=` de la
      // petición (pudo abrir otra después); si no viene o no es una clave, la guardada con SU alta, que quizá empezó en otro aparato.
      // Al progreso sólo entra la de su alta (`nuevoNegocio.ts`): ni la de la petición ni la cotización firmada se guardan.
      const ligaGuardada = (progress.v2SetupData as Record<string, any> | null)?.hybrid?.ligaDelPlan
      if (versionDelEditor)
        planQuote = planQuoteDeLaVersion(
          versionDelEditor,
          // La liga de un Pro o Premium oculto de la v2 vale también con el interruptor apagado (decisión 8, prueba A7 de
          // `plan-offer.alta`): apagarla aquí quitaba lo de antes (Codex D2 código r1, corrección del plan r2 #3).
          cotizarOferta(versionDelEditor, organizationId, new Date(), ligaDeLaPeticion(req.query?.liga) ?? ligaDeLaPeticion(ligaGuardada)),
        )
    } catch (error) {
      logger.warn('onboarding progress: no se pudo leer la oferta de planes; planQuote sale como hoy', {
        organizationId,
        error: error instanceof Error ? error.message : String(error),
      })
    }

    const delAlta = venue ? await compraYPruebaDelAlta(organizationId, venue.id, !!progress.completedAt) : {}

    // Codex código r3 #5 (spec §3.6): con `?liga=` la respuesta trae la cotización firmada de un plan oculto; es además el progreso
    // de una organización: nunca en una caché, con o sin liga (como la oferta pública con liga).
    res.set('Cache-Control', 'no-store')
    res.status(200).json({
      featureFlags: onboardingFeatureFlags(),
      progress: {
        id: progress.id,
        currentStep: progress.currentStep,
        launchOffer,
        planActivation: {
          status: progress.planActivationStatus,
          attempt: progress.planActivationAttempt,
          activatedAt: progress.planActivatedAt,
          // Plan Básico: la modalidad REAL para la recarga y «Volver a comprobar». ADITIVO; sin prueba o sin Stripe, no viaja.
          ...(await modalidadDelAlta(organizationId, progress)),
        },
        legal: legalConsentState(progress.termsVersion),
        planQuote,
        // Planes libres D2-0 (Codex D2 plan r1 #6): si el SERVIDOR vende los planes nuevos. El número de la versión no lo dice (la v2
        // vigente manda aunque esto se apague, decisión 8); sin esto el alta ofrecería planes que el SERVIDOR rechaza. ADITIVO.
        planesLibresListos: PLANES_LIBRES_LISTOS,
        ...delAlta,
        completedSteps: progress.completedSteps,
        completionPercentage,
        startedAt: progress.startedAt,
        completedAt: progress.completedAt,
        // Step data (sanitized - don't expose sensitive info)
        step1_userInfo: progress.step1_userInfo,
        step2_onboardingType: progress.step2_onboardingType,
        step3_businessInfo: progress.step3_businessInfo,
        step4_menuData: progress.step4_menuData,
        step5_teamInvites: progress.step5_teamInvites,
        step6_selectedFeatures: progress.step6_selectedFeatures,
        step7_kycDocuments: progress.step7_kycDocuments,
        wizardVersion: progress.wizardVersion,
        v2SetupData: progress.v2SetupData,
        paymentProviders,
        ...(tpvPurchase ? { tpvPurchase } : {}),
        // Provisional venue ID/slug — set when ensureVenueForOnboarding
        // succeeded. PaymentProvidersStep + BuyTpvStep need this to invoke
        // venue-scoped backend APIs before the wizard finishes.
        ...(venue ? { venueId: venue.id, venueSlug: venue.slug } : {}),
        // Don't expose step8_paymentInfo for security (contains CLABE)
        // ADITIVO: lo que la persona ya escribió en el formulario de la landing, para que el /setup no
        // se lo vuelva a pedir en blanco (27-oct). Ruta con sesión y guarda de dueño: son sus propios datos.
        ...(await negocioSugerido(organizationId, progress.acquisitionSource)),
      },
    })
  } catch (error) {
    logger.error('Error getting onboarding progress:', error)
    next(error)
  }
}

/**
 * Planes libres D2-0 (Codex D2 plan r2 #1 y #2): lo que el alta necesita para recuperarse desde cualquier aparato, dicho por el SERVIDOR.
 * Sin terminar: `compraDelAlta`, la última compra de su sucursal que espera pago o ya se pagó (pagada en otro aparato, el alta la cierra
 * al volver). Terminada: `pruebaLocal`, la prueba que manda (plan de su versión aunque se retire, fin y los 3 días para pagar), para
 * «Todo listo» tras recargar. ADITIVO; si la lectura falla, no viaja y el progreso sale igual.
 */
async function compraYPruebaDelAlta(organizationId: string, venueId: string, terminada: boolean) {
  try {
    if (!terminada) {
      const compra = await prisma.hybridPurchase.findFirst({
        where: { venueId, status: { notIn: ['QUOTED', 'CANCELLED', 'EXPIRED'] } },
        orderBy: [{ acceptedAt: 'desc' }, { id: 'desc' }],
        select: { id: true, status: true },
      })
      return compra ? { compraDelAlta: compra } : {}
    }
    // Del estado común del plan (guardia `lectoresDelPlan`), y sólo con la marca de contratos nuevos (la pone la prueba local al crearse):
    // a un alta clásica no le cuesta una lectura de más (guardia `lectoresCompartidosSinContratosNuevos`).
    const marca = await prisma.venue.findFirst({ where: { id: venueId, organizationId }, select: { conContratosNuevos: true } })
    if (!marca?.conContratosNuevos) return {}
    // Estricto (guardia `lectorDelPlanDegrada`): una lectura incompleta lanza y el progreso sale sin `pruebaLocal` (el catch de abajo).
    const { manda, obligacion } = await estadoDelPlan(venueId, new Date())
    // Codex D2 código r1 #7: si ya dejó una tarjeta para cobrar al terminar (otro aparato, «Tu plan»), «Todo listo» no dice «no se cobra».
    return manda.fuente === 'LOCAL' && manda.tipo === 'PRUEBA'
      ? {
          pruebaLocal: {
            planId: manda.planId,
            planName: manda.planName,
            // Codex D2 código r3 #4: el fin de SU contrato (una cortesía de otro plan alarga la cobertura, no la prueba).
            endsAt: manda.finDelContrato ?? manda.finDeCobertura,
            graciaHasta: manda.finDeGracia,
            // Codex D2 código r2 #6: sólo un cobro que sigue en pie, con SU fecha (uno en curso, fallido o en revisión no se anuncia).
            cobraEl: obligacion?.estado === 'AL_DIA' ? (obligacion.seCobraEl ?? null) : null,
            // r3 #2: con un cobro en cualquier estado (también en curso) «Todo listo» no dice «no se te cobra nada solo».
            conTarjeta: !!obligacion,
          },
        }
      : {}
  } catch (error) {
    logger.warn('onboarding progress: no se pudo leer la compra o la prueba del alta; se omite', {
      organizationId,
      error: error instanceof Error ? error.message : String(error),
    })
    return {}
  }
}

/** El placeholder con el que nace la organización cuando el formulario no trae negocio (signup.service). */
const NOMBRE_DE_RELLENO = 'Nuevo Negocio'

/**
 * Nombre y teléfono del negocio que la persona ya dio en la landing. Sólo para altas de landing:
 * en el registro directo la organización nace sin nombre real y no hay nada que sugerir.
 */
async function negocioSugerido(
  organizationId: string,
  acquisitionSource: string | null,
): Promise<{ suggestedBusiness?: { name: string; phone: string | null } }> {
  if (!acquisitionSource?.startsWith('landing')) return {}
  const org = await prisma.organization.findUnique({ where: { id: organizationId }, select: { name: true, phone: true } }).catch(() => null)
  const name = org?.name?.trim()
  if (!name || name === NOMBRE_DE_RELLENO) return {}
  return { suggestedBusiness: { name, phone: org?.phone?.trim() || null } }
}

/**
 * PUT /api/v1/onboarding/organizations/:organizationId/step/1
 *
 * Updates Step 1: User Info
 */
export async function updateStep1(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { organizationId } = req.params
    const { email, firstName, lastName, phone } = req.body

    const progress = await onboardingProgressService.updateOnboardingStep(organizationId, 1, {
      step1_userInfo: { email, firstName, lastName, phone },
    })

    logger.info(`Step 1 completed for organization: ${organizationId}`)

    res.status(200).json({
      message: 'Step 1 completed successfully',
      currentStep: progress.currentStep,
    })
  } catch (error) {
    logger.error('Error updating Step 1:', error)
    next(error)
  }
}

/**
 * PUT /api/v1/onboarding/organizations/:organizationId/step/2
 *
 * Updates Step 2: Onboarding Type (Demo vs Real)
 */
export async function updateStep2(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { organizationId } = req.params
    const { onboardingType } = req.body

    const progress = await onboardingProgressService.updateOnboardingStep(organizationId, 2, {
      step2_onboardingType: onboardingType,
    })

    logger.info(`Step 2 completed for organization: ${organizationId}, type: ${onboardingType}`)

    res.status(200).json({
      message: 'Step 2 completed successfully',
      currentStep: progress.currentStep,
    })
  } catch (error) {
    logger.error('Error updating Step 2:', error)
    next(error)
  }
}

/**
 * PUT /api/v1/onboarding/organizations/:organizationId/step/3
 *
 * Updates Step 3: Business Info
 */
export async function updateStep3(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { organizationId } = req.params
    const businessInfo = req.body

    const progress = await onboardingProgressService.updateOnboardingStep(organizationId, 3, {
      step3_businessInfo: businessInfo,
    })

    logger.info(`Step 3 completed for organization: ${organizationId}`)

    res.status(200).json({
      message: 'Step 3 completed successfully',
      currentStep: progress.currentStep,
    })
  } catch (error) {
    logger.error('Error updating Step 3:', error)
    next(error)
  }
}

/**
 * PUT /api/v1/onboarding/organizations/:organizationId/step/4
 *
 * Updates Step 4: Menu Data (manual entry)
 */
export async function updateStep4(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { organizationId } = req.params
    const menuData = req.body

    const progress = await onboardingProgressService.updateOnboardingStep(organizationId, 4, {
      step4_menuData: menuData,
    })

    logger.info(`Step 4 completed for organization: ${organizationId}`)

    res.status(200).json({
      message: 'Step 4 completed successfully',
      currentStep: progress.currentStep,
    })
  } catch (error) {
    logger.error('Error updating Step 4:', error)
    next(error)
  }
}

/**
 * POST /api/v1/onboarding/organizations/:organizationId/upload-menu-csv
 *
 * Uploads and validates a CSV file for menu import (Step 4 alternative)
 */
export async function uploadMenuCSV(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { organizationId } = req.params

    // Check if file was uploaded (using multer middleware)
    if (!req.file) {
      throw new BadRequestError('No CSV file uploaded')
    }

    const fileBuffer = req.file.buffer
    const parseResult = await parseMenuCSV(fileBuffer)

    // Check for parsing errors
    if (parseResult.errors.length > 0) {
      res.status(400).json({
        message: 'CSV validation failed',
        errors: parseResult.errors,
        warnings: parseResult.warnings,
        validRows: parseResult.validRows,
        totalRows: parseResult.totalRows,
      })
      return
    }

    // Save menu data to onboarding progress
    const progress = await onboardingProgressService.updateOnboardingStep(organizationId, 4, {
      step4_menuData: {
        method: 'csv',
        categories: parseResult.categories,
        products: parseResult.products,
      },
    })

    logger.info(`Menu CSV uploaded for organization: ${organizationId}, ${parseResult.validRows} products`)

    res.status(200).json({
      message: 'CSV uploaded and validated successfully',
      currentStep: progress.currentStep,
      summary: {
        categoriesCreated: parseResult.categories.length,
        productsCreated: parseResult.products.length,
        warnings: parseResult.warnings,
      },
    })
  } catch (error) {
    logger.error('Error uploading menu CSV:', error)
    next(error)
  }
}

/**
 * GET /api/v1/onboarding/menu-template
 *
 * Downloads a CSV template for menu import
 */
export function getMenuTemplate(req: Request, res: Response, next: NextFunction): void {
  try {
    const csvTemplate = generateMenuCSVTemplate()

    res.setHeader('Content-Type', 'text/csv; charset=utf-8')
    res.setHeader('Content-Disposition', 'attachment; filename="menu-template.csv"')
    res.status(200).send(csvTemplate)

    logger.info('Menu CSV template downloaded')
  } catch (error) {
    logger.error('Error generating menu template:', error)
    next(error)
  }
}

/**
 * PUT /api/v1/onboarding/organizations/:organizationId/step/5
 *
 * Updates Step 5: Team Invites (optional)
 */
export async function updateStep5(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { organizationId } = req.params
    const { teamInvites } = req.body

    const progress = await onboardingProgressService.updateOnboardingStep(organizationId, 5, {
      step5_teamInvites: teamInvites,
    })

    logger.info(`Step 5 completed for organization: ${organizationId}, ${teamInvites.length} invites`)

    res.status(200).json({
      message: 'Step 5 completed successfully',
      currentStep: progress.currentStep,
    })
  } catch (error) {
    logger.error('Error updating Step 5:', error)
    next(error)
  }
}

/**
 * PUT /api/v1/onboarding/organizations/:organizationId/step/6
 *
 * Updates Step 6: Selected Premium Features
 */
export async function updateStep6(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { organizationId } = req.params
    const { selectedFeatures } = req.body

    logger.info(`🎯 Step 6: Saving selected features for organization ${organizationId}:`, {
      selectedFeatures,
      count: selectedFeatures?.length || 0,
    })

    const progress = await onboardingProgressService.updateOnboardingStep(organizationId, 6, {
      step6_selectedFeatures: selectedFeatures,
    })

    logger.info(`✅ Step 6 completed for organization: ${organizationId}`, {
      savedFeatures: progress.step6_selectedFeatures,
    })

    res.status(200).json({
      message: 'Step 6 completed successfully',
      currentStep: progress.currentStep,
    })
  } catch (error) {
    logger.error('Error updating Step 6:', error)
    next(error)
  }
}

/**
 * POST /api/v1/onboarding/setup-intent
 *
 * Creates a Stripe SetupIntent for onboarding (no customer yet)
 * Used to validate card details before venue creation
 */
export async function createSetupIntent(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const clientSecret = await createOnboardingSetupIntent()

    logger.info('✅ Created onboarding SetupIntent for card validation')

    res.status(200).json({
      success: true,
      data: {
        clientSecret,
      },
    })
  } catch (error) {
    logger.error('Error creating onboarding SetupIntent:', error)
    next(error)
  }
}

/**
 * PUT /api/v1/onboarding/organizations/:organizationId/step/7
 *
 * Updates Step 7: KYC Documents
 */
export async function updateStep7(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { organizationId } = req.params
    const { entityType, documents } = req.body

    const progress = await onboardingProgressService.updateOnboardingStep(organizationId, 7, {
      step7_kycDocuments: { entityType, documents },
    })

    logger.info(`Step 7 (KYC Documents) completed for organization: ${organizationId}`)

    res.status(200).json({
      message: 'Step 7 completed successfully',
      currentStep: progress.currentStep,
    })
  } catch (error) {
    logger.error('Error updating Step 7:', error)
    next(error)
  }
}

/**
 * PUT /api/v1/onboarding/organizations/:organizationId/kyc/document/:documentKey
 *
 * Uploads a single KYC document during onboarding
 */
export async function uploadKycDocument(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { organizationId, documentKey } = req.params
    const file = req.file as Express.Multer.File

    if (!file) {
      throw new BadRequestError('No document provided')
    }

    // Valid document keys
    const validDocumentKeys = ['ine', 'rfcDocument', 'comprobanteDomicilio', 'caratulaBancaria', 'actaDocument', 'poderLegal']
    if (!validDocumentKeys.includes(documentKey)) {
      throw new BadRequestError(`Invalid document key: ${documentKey}. Valid keys are: ${validDocumentKeys.join(', ')}`)
    }

    const result = await onboardingProgressService.uploadKycDocument(organizationId, documentKey, {
      buffer: file.buffer,
      originalname: file.originalname,
      mimetype: file.mimetype,
    })

    logger.info(`KYC document uploaded for organization ${organizationId}: ${documentKey}`)

    res.status(200).json({
      success: true,
      message: 'Document uploaded successfully',
      data: {
        documentKey: result.documentKey,
        url: result.url,
      },
    })
  } catch (error) {
    logger.error('Error uploading KYC document:', error)
    next(error)
  }
}

/**
 * PUT /api/v1/onboarding/organizations/:organizationId/step/8
 *
 * Updates Step 8: CLABE Payment Info
 */
export async function updateStep8(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { organizationId } = req.params
    const { clabe, bankName, accountHolder } = req.body

    // Validate CLABE using our validator
    if (!validateCLABE(clabe)) {
      throw new BadRequestError('Invalid CLABE. Please check the number and try again.')
    }

    const progress = await onboardingProgressService.updateOnboardingStep(organizationId, 8, {
      step8_paymentInfo: { clabe, bankName, accountHolder },
    })

    logger.info(`Step 8 (Payment Info) completed for organization: ${organizationId}`)

    res.status(200).json({
      message: 'Step 8 completed successfully',
      currentStep: progress.currentStep,
    })
  } catch (error) {
    logger.error('Error updating Step 8:', error)
    next(error)
  }
}

/**
 * 🔴 Codex R14: el candado de finalización exige que el cobro del plan siga EXACTAMENTE como se evaluó (estado, intento y
 * lease). Con sólo `completedAt: null`, entre leer el progreso y tomar el candado `activate-plan` podía tomar el lease y
 * cobrar, y esta finalización —decidida sobre la lectura vieja— cerraba el alta encima: cobrado y sin poder recuperarlo.
 */
function candadoSiElCobroNoSeMovio(
  organizationId: string,
  progress: { planActivationStatus?: unknown; planActivationAttempt?: number | null; planActivationLeaseUntil?: Date | null },
) {
  return {
    organizationId,
    completedAt: null,
    planActivationStatus: progress.planActivationStatus as never,
    planActivationAttempt: progress.planActivationAttempt ?? undefined,
    planActivationLeaseUntil: progress.planActivationLeaseUntil,
  }
}

/** `completedAt` también es el candado temprano; sólo la marca de la organización acredita el cierre final. */
async function exigirAltaTerminada(organizationId: string): Promise<void> {
  const actual = await prisma.onboardingProgress.findUnique({
    where: { organizationId },
    select: { completedAt: true, organization: { select: { onboardingCompletedAt: true } } },
  })
  if (!actual?.completedAt || !actual.organization.onboardingCompletedAt) {
    throw new ConflictError('Tu registro se está terminando. Vuelve a intentar en unos segundos.', 'PLAN_ACTIVATION_IN_PROGRESS')
  }
}

/**
 * Planes libres D2-0 (Codex D2 plan r1 #1): la sucursal de un alta que YA terminó por otro camino (la prueba sin tarjeta la cierra en
 * su transacción, sin guardar el paso del plan). Terminada = progreso y organización marcados y la sucursal fuera de `ONBOARDING`
 * (lo mismo que `leerAlta` de `terminarAltaCobrada.ts`); si no, `null` y el alta sigue su camino de siempre.
 */
async function sucursalDeAltaTerminada(organizationId: string, progresoTerminado: boolean) {
  if (!progresoTerminado) return null
  const [organizacion, venue] = await Promise.all([
    prisma.organization.findUnique({ where: { id: organizationId }, select: { onboardingCompletedAt: true } }),
    prisma.venue.findFirst({
      where: { organizationId },
      select: { id: true, slug: true, name: true, status: true },
      orderBy: { createdAt: 'asc' },
    }),
  ])
  return organizacion?.onboardingCompletedAt && venue && venue.status !== 'ONBOARDING' ? venue : null
}

/** La renovación vive en `services/onboarding/sesionTrasElAlta.ts` (también la usa `/auth/status` desde H0, 28-oct). */
/**
 * Codex D2 código r4 #3 y r5 #1-#2: «Entrar a Avoqado» sobre un alta que ya cerró otro (el barrido de la compra del alta, que no sabe el
 * idioma). Sólo sube del español de fábrica al inglés que trae la petición: nunca pisa un idioma ya elegido (otra pestaña en español) ni
 * escribe si la petición no lo trae (un cliente viejo).
 */
async function guardarIdiomaDeLaPantalla(req: Request, venueId: string): Promise<void> {
  if (req.body?.language !== 'en') return
  await prisma.venue.updateMany({ where: { id: venueId, language: 'es' }, data: { language: 'en' } })
}

async function renovarSesionConLaSucursal(req: Request, res: Response, venueId: string): Promise<void> {
  await renovarSesion((req as any).authContext, res, venueId)
}

/**
 * POST /api/v1/onboarding/organizations/:organizationId/complete
 *
 * Completes onboarding and creates the venue
 */
export async function completeOnboarding(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { organizationId } = req.params
    const { stripePaymentMethodId } = req.body // Payment method from Stripe Elements
    const authContext = (req as any).authContext

    if (!authContext || !authContext.userId) {
      throw new BadRequestError('User authentication required')
    }

    // Get full onboarding progress
    const progress = await onboardingProgressService.getOnboardingProgress(organizationId)

    if (!progress) {
      throw new NotFoundError('Onboarding progress not found')
    }

    // 🔴 D8 (26-oct): este carril no tiene paso de plan. Un alta del asistente nuevo, o cualquiera con el plan obligatorio,
    // terminaba aquí sin plan ni tarjeta (armando step/2, step/3 y complete a mano) y el POS la dejaba entrar.
    if (progress.wizardVersion === 2 || requiresBaseSubscriptionPlan()) {
      throw new BadRequestError('Termina tu alta en dashboard.avoqado.io/setup: ahí eliges tu plan.', 'ALTA_EN_SETUP')
    }

    // Validate required steps completed
    if (!progress.step2_onboardingType) {
      throw new BadRequestError('Step 2 (Onboarding Type) must be completed')
    }

    if (!progress.step3_businessInfo) {
      throw new BadRequestError('Step 3 (Business Info) must be completed')
    }

    // 🔴 Codex R14: con el lease VIVO el cobro está en vuelo — Stripe todavía no muestra nada, así que la búsqueda de
    // abajo no lo vería. Mismo 409 que la finalización V2.
    if (
      progress.planActivationStatus === PLAN_ACTIVATION_STATUS.IN_PROGRESS &&
      progress.planActivationLeaseUntil &&
      progress.planActivationLeaseUntil > new Date()
    ) {
      throw new ConflictError('Tu pago se está confirmando. Vuelve a intentar en unos segundos.', 'PLAN_ACTIVATION_IN_PROGRESS')
    }

    // 🔴 Codex R13: este carril viejo NO cobra ni recupera nada en Stripe. Si el alta V2 dejó un cobro de plan sin
    // cerrar, terminar aquí fijaba `completedAt` y `activate-plan` ya no podía recuperarlo: cobrado y sin acceso.
    if (
      progress.planActivationStatus === PLAN_ACTIVATION_STATUS.IN_PROGRESS &&
      (await planActivationService.hayCobroDelAltaSinCerrar({
        organizationId,
        planActivationStatus: progress.planActivationStatus,
        planActivationAttempt: progress.planActivationAttempt,
        planStripeSubscriptionId: progress.planStripeSubscriptionId,
        planOfferVersionNumber: progress.planOfferVersionNumber,
      }))
    ) {
      throw new ConflictError(
        'Tienes un pago de plan sin confirmar. Confírmalo antes de terminar tu alta: no se te cobrará dos veces.',
        'PLAN_CHARGE_PENDING',
      )
    }

    // OPTIMISTIC LOCKING: Atomically mark as completing BEFORE creating venue
    // This prevents race condition where double-click creates 2 venues
    const lockResult = await prisma.onboardingProgress.updateMany({
      where: candadoSiElCobroNoSeMovio(organizationId, progress),
      data: {
        completedAt: new Date(),
      },
    })

    // Otra petición tiene el candado, terminó el alta o movió el cobro desde nuestra lectura.
    if (lockResult.count === 0) {
      await exigirAltaTerminada(organizationId)
      const existingVenue = await prisma.venue.findFirst({
        where: { organizationId },
        select: { id: true, slug: true, name: true, status: true },
      })

      if (existingVenue) {
        logger.info(
          `⚠️ Onboarding already completed (race condition prevented) for organization ${organizationId}, returning existing venue ${existingVenue.id}`,
        )
        await renovarSesionConLaSucursal(req, res, existingVenue.id)
        res.status(200).json({
          message: 'Onboarding already completed',
          venue: existingVenue,
          summary: {
            categoriesCreated: 0,
            productsCreated: 0,
            demoDataSeeded: false,
          },
        })
        return
      }

      throw new ConflictError('Tu registro se está terminando. Vuelve a intentar en unos segundos.', 'PLAN_ACTIVATION_IN_PROGRESS')
    }

    logger.info(`🔒 Acquired onboarding lock for organization ${organizationId}`)

    // Log payment method and features before creating venue
    logger.info(`🎯 Completing onboarding for organization ${organizationId}:`, {
      stripePaymentMethodId: stripePaymentMethodId || 'none',
      selectedFeatures: progress.step6_selectedFeatures || [],
      featuresCount: (progress.step6_selectedFeatures || []).length,
      onboardingType: progress.step2_onboardingType,
    })

    // Prepare venue creation input
    const venueInput: venueCreationService.CreateVenueInput = {
      organizationId,
      userId: authContext.userId, // Pass userId to create StaffVenue
      onboardingType: progress.step2_onboardingType,
      businessInfo: progress.step3_businessInfo as any,
      menuData: progress.step4_menuData as any,
      kycDocuments: progress.step7_kycDocuments as any, // KYC documents from step 7
      paymentInfo: progress.step8_paymentInfo as any, // Payment info from step 8
      selectedFeatures: progress.step6_selectedFeatures || [],
      stripePaymentMethodId, // Pass payment method for trial setup
      teamInvites: progress.step5_teamInvites as any, // Pass team invites for processing
    }

    // Create venue and assign to user
    // If this fails, we need to release the lock (rollback completedAt)
    let result: Awaited<ReturnType<typeof venueCreationService.createVenueFromOnboarding>>
    try {
      result = await venueCreationService.createVenueFromOnboarding(venueInput)
    } catch (venueError) {
      // Rollback: Reset completedAt so user can retry
      logger.error(`❌ Venue creation failed for organization ${organizationId} - rolling back lock`, venueError)
      await prisma.onboardingProgress.update({
        where: { organizationId },
        data: { completedAt: null },
      })
      throw venueError
    }

    await prisma.organization.update({
      where: { id: organizationId },
      data: { onboardingCompletedAt: new Date() },
    })

    logger.info(`✅ Onboarding completed for organization: ${organizationId}, venue: ${result.venue.id}, user: ${authContext.userId}`)

    await renovarSesionConLaSucursal(req, res, result.venue.id)

    res.status(201).json({
      message: 'Onboarding completed successfully',
      venue: result.venue,
      summary: {
        categoriesCreated: result.categoriesCreated,
        productsCreated: result.productsCreated,
        demoDataSeeded: result.demoDataSeeded,
      },
    })
  } catch (error) {
    logger.error('Error completing onboarding:', error)
    next(error)
  }
}

/**
 * Single source of truth for the base-subscription plan gate.
 *
 * This flag has to be true in TWO places for the wizard to work — here and in the
 * dashboard build (`VITE_ENABLE_VENUE_BASE_SUBSCRIPTION`) — and between 2026-05-27
 * and 2026-07-27 they disagreed: the backend demanded a plan while the deployed
 * wizard, built without the flag, never rendered the plan step. The funnel died
 * silently. Every organization that reached the end got
 * "Falta elegir tu plan" with no step to go back to, and the 400 looked like
 * ordinary field validation, so nothing escalated it. Zero organizations completed
 * onboarding in those two months.
 *
 * The flag is now published in `GET /onboarding/status` (`featureFlags`) so the
 * wizard can derive the step list from the SERVER instead of from its own build
 * env — one source of truth, no way to drift. Until the dashboard adopts that
 * field, the two env vars must still be flipped together.
 */
// Declared as a `function` (not `const` + arrow) ON PURPOSE: onboarding.routes.ts
// calls this at MODULE-LOAD time to decide whether to register the plan-setup-intent
// route. A function declaration is hoisted, so it survives an indirect import cycle;
// a const arrow would sit in the temporal dead zone and crash the server at boot.
// Its neighbours used at load time (planSetupIntent, testPaymentLink) are declarations
// for the same reason.
export function requiresBaseSubscriptionPlan(): boolean {
  return process.env.ENABLE_VENUE_BASE_SUBSCRIPTION === 'true'
}

/**
 * S7 — el asistente corto (spec 2026-09-17 § 8.1).
 *
 * 🔴 Es un AND con el candado del plan, no un interruptor suelto: el asistente corto termina en
 * la pantalla de oferta, que cobra. Con `ENABLE_VENUE_BASE_SUBSCRIPTION` apagado esa pantalla no
 * tiene nada que cobrar y el alta quedaría sin final.
 *
 * 🔴 Y se publica DESDE EL SERVIDOR, nunca desde una variable de build del dashboard: es
 * exactamente el desfase que dejó el embudo muerto dos meses (ver el comentario de arriba).
 */
export function shortOnboardingEnabled(): boolean {
  return process.env.ONBOARDING_SHORT_FLOW === 'true' && requiresBaseSubscriptionPlan()
}

/** Las banderas que el dashboard lee para armar su lista de pasos. Una sola fuente. */
export function onboardingFeatureFlags() {
  return {
    requiresBaseSubscriptionPlan: requiresBaseSubscriptionPlan(),
    shortOnboarding: shortOnboardingEnabled(),
  }
}

/**
 * GET /api/v1/onboarding/status
 *
 * Returns the current user's primary organization and onboarding progress.
 * Used by the V2 SetupWizard to restore state and get orgId.
 */
export async function getOnboardingStatus(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const staffId = (req as any).user?.sub || (req as any).user?.id
    if (!staffId) {
      res.status(401).json({ message: 'Not authenticated' })
      return
    }

    // Find the user's primary organization
    const staffOrg = await prisma.staffOrganization.findFirst({
      where: { staffId, isPrimary: true, isActive: true },
      include: {
        organization: {
          select: { id: true, name: true, slug: true, onboardingCompletedAt: true },
        },
      },
    })

    if (!staffOrg?.organization) {
      res.status(404).json({ message: 'No organization found' })
      return
    }

    const org = staffOrg.organization

    // Get onboarding progress
    const progress = await prisma.onboardingProgress.findUnique({
      where: { organizationId: org.id },
    })

    const paymentProviders = progress ? onboardingProgressService.parseV2Step8(progress.v2SetupData) : null

    res.status(200).json({
      organization: org,
      onboardingProgress: progress,
      paymentProviders,
      // Additive: lets the wizard build its step list from the backend gate
      // instead of its own build-time env var. Old clients ignore it.
      featureFlags: onboardingFeatureFlags(),
    })
  } catch (error) {
    next(error)
  }
}

// =============================================
// V2 Setup Wizard Controllers
// =============================================

/**
 * PUT /api/v1/onboarding/organizations/:organizationId/v2/step/:stepNumber
 *
 * Saves V2 step data
 */
export async function saveV2Step(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { organizationId, stepNumber } = req.params
    const stepData = req.body
    const step = parseInt(stepNumber, 10)

    // Per-step validation for critical fields
    if (step === 2) {
      if (!stepData.businessName || typeof stepData.businessName !== 'string' || stepData.businessName.trim().length === 0) {
        throw new BadRequestError('El nombre del negocio es requerido')
      }
    }

    if (step === 3) {
      if (!stepData.businessType || typeof stepData.businessType !== 'string') {
        throw new BadRequestError('El tipo de negocio es requerido')
      }
      if (!Object.values(VenueType).includes(stepData.businessType as VenueType)) {
        throw new BadRequestError(`Tipo de negocio invalido: ${stepData.businessType}`)
      }
    }

    if (step === 4) {
      if (!stepData.entityType || typeof stepData.entityType !== 'string') {
        throw new BadRequestError('El tipo de entidad es requerido')
      }
      // entitySubType should be the parent EntityType enum value
      if (stepData.entitySubType && !Object.values(EntityType).includes(stepData.entitySubType as EntityType)) {
        throw new BadRequestError(`Tipo de entidad padre invalido: ${stepData.entitySubType}`)
      }
    }

    if (step === 5) {
      if (!stepData.legalFirstName || typeof stepData.legalFirstName !== 'string' || stepData.legalFirstName.trim().length === 0) {
        throw new BadRequestError('El nombre legal es requerido')
      }
      if (!stepData.legalLastName || typeof stepData.legalLastName !== 'string' || stepData.legalLastName.trim().length === 0) {
        throw new BadRequestError('El apellido legal es requerido')
      }
    }

    if (step === 7) {
      if (!stepData.clabe || typeof stepData.clabe !== 'string') {
        throw new BadRequestError('La CLABE es requerida')
      }
      if (!/^\d{18}$/.test(stepData.clabe)) {
        throw new BadRequestError('La CLABE debe tener exactamente 18 digitos')
      }
      if (!validateCLABE(stepData.clabe)) {
        throw new BadRequestError('La CLABE es invalida (checksum incorrecto)')
      }
      if (!stepData.accountHolder || typeof stepData.accountHolder !== 'string' || stepData.accountHolder.trim().length === 0) {
        throw new BadRequestError('El nombre del titular es requerido')
      }
    }

    // Plan Básico: el plan guardado (en cualquier paso: su número cambia con los pasos opcionales) sólo lleva `basicPlan`
    // con la prueba de Pro mensual sin pagar hoy.
    const planDelPaso = stepData?.plan
    if (planDelPaso && typeof planDelPaso === 'object' && !onboardingProgressService.basicPlanValido(planDelPaso)) {
      throw new BadRequestError(onboardingProgressService.MENSAJE_BASIC_PLAN_INVALIDO, 'BASIC_PLAN_INVALID')
    }

    const progress = await onboardingProgressService.saveV2StepData(organizationId, step, stepData)

    logger.info(`V2 Step ${stepNumber} saved for organization: ${organizationId}`)

    res.status(200).json({
      success: true,
      message: `Step ${stepNumber} saved successfully`,
      currentStep: progress.currentStep,
    })
  } catch (error) {
    logger.error('Error saving V2 step:', error)
    next(error)
  }
}

/**
 * POST /api/v1/onboarding/organizations/:organizationId/v2/accept-terms
 *
 * Records terms acceptance
 */
export async function acceptV2Terms(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { organizationId } = req.params
    const { termsVersion } = req.body
    const ipAddress = ipDelCliente(req) || 'unknown'

    // 🔴 TRES caminos, y el segundo es lo que hace posible el despliegue escalonado (spec § 4.1):
    //   1. una versión declarada → se guarda y el consentimiento queda cubierto;
    //   2. una cadena con FORMA DE FECHA → se guarda, se registra, y `consentRequired` sigue en
    //      true para que el dashboard nuevo vuelva a pedir la casilla;
    //   3. cualquier otra cosa → 409.
    //
    // El punto 2 no es laxitud: el dashboard que está HOY en producción manda la fecha del día
    // (`SetupWizard.tsx:332`). Rechazarla dejaría atrapada, sin mensaje, a toda el alta en vuelo
    // de la ventana entre el deploy del servidor y el del dashboard.
    if (!isAcceptedLegalVersion(termsVersion)) {
      if (isLegacyDateVersion(termsVersion)) {
        logger.info('accept-terms: versión legal heredada (forma de fecha) del dashboard viejo', {
          organizationId,
          termsVersion,
          versionVigente: LEGAL_VERSIONS.current,
        })
      } else {
        // 409 y no 400: el cuerpo está bien formado; lo que no coincide es el ESTADO del texto
        // legal que el cliente cree vigente contra el que este servidor declara.
        throw new ConflictError('La versión de los términos no es válida. Recarga la página e inténtalo de nuevo.', 'LEGAL_VERSION_UNKNOWN')
      }
    }

    const progress = await onboardingProgressService.acceptV2Terms(organizationId, termsVersion, ipAddress)

    logger.info(`V2 Terms accepted for organization: ${organizationId}`)

    res.status(200).json({
      success: true,
      message: 'Terms accepted successfully',
      currentStep: progress.currentStep,
      legal: legalConsentState(progress.termsVersion),
    })
  } catch (error) {
    logger.error('Error accepting V2 terms:', error)
    next(error)
  }
}

/**
 * 🔴 Codex C4 (22-sep): el cobro del carril viejo del alta quedó DUDOSO. Se suelta la marca del asistente (para que el
 * reintento pueda entrar) pero el cobro queda EN CURSO con el mismo lease de `activatePlan`: mientras dure, la regla común
 * no deja abrir otra compra desde el dashboard. El siguiente intento —este carril o `activate-plan`— recupera la
 * suscripción por el id que `alCrearEnStripe` guardó, o la ve viva en Stripe; nunca cobra a ciegas.
 */
async function dejarCobroEnCurso(organizationId: string): Promise<never> {
  await prisma.onboardingProgress.updateMany({
    where: { organizationId },
    data: {
      completedAt: null,
      planActivationStatus: PLAN_ACTIVATION_STATUS.IN_PROGRESS,
      planActivationLeaseUntil: new Date(Date.now() + planActivationService.LEASE_MS),
    },
  })
  throw new AppError(
    'Estamos confirmando tu pago con el banco. Vuelve a intentarlo en unos minutos; no se te cobrará dos veces.',
    503,
    true,
    'PLAN_ACTIVATION_PENDING',
  )
}

/** El cobro del alta quedó concedido: `activate-plan` y cualquier reintento lo ven como YA cobrado (y con su id). */
async function marcarPlanCobrado(organizationId: string, subscriptionId: string): Promise<void> {
  await prisma.onboardingProgress.updateMany({
    where: { organizationId },
    data: { planActivationStatus: PLAN_ACTIVATION_STATUS.ACTIVE, planActivationLeaseUntil: null, planStripeSubscriptionId: subscriptionId },
  })
}

/**
 * Plan Básico: cómo termina la prueba del plan que el alta dejó cobrado, leído de Stripe ahora (nunca de lo pedido).
 * Acotada y tolerante: sin plan cobrado, sin suscripción o si Stripe no contesta, `{}` y la respuesta sale igual.
 */
async function modalidadDelAlta(
  organizationId: string,
  progreso?: { planActivationStatus: string | null; planStripeSubscriptionId: string | null },
): Promise<{
  trialModality?: 'RENEWS_AS_PRO' | 'ENDS_FREE'
  trialEndsAt?: string
  sinTarjeta?: true
  tarjetaQueCobrara?: TarjetaVisible | null
  noHabraCobro?: boolean
}> {
  try {
    const p =
      progreso ??
      (await prisma.onboardingProgress.findUnique({
        where: { organizationId },
        select: { planActivationStatus: true, planStripeSubscriptionId: true },
      }))
    if (p?.planActivationStatus !== PLAN_ACTIVATION_STATUS.ACTIVE || !p.planStripeSubscriptionId) return {}
    // UNA lectura, acotada (5 s, sin reintentos): de ella salen la modalidad y, con una prueba sin tarjeta, su aviso.
    const sub = await suscripcionConTopeCorto(p.planStripeSubscriptionId)
    const modalidad = modalidadDePrueba(sub)
    if (!modalidad.sinTarjeta) return modalidad
    // B2 Task 6 (b2-r8 #9, b2-r9 #7): la prueba sin tarjeta dice, leído de Stripe ahora, qué tarjeta cobraría y si habrá cobro. Es el
    // mismo ayudante que la respuesta de «Terminar» y de `activate-plan`, y nunca lanza: si la tarjeta no se puede leer (o tarda
    // más que su tope), `tarjetaQueCobrara` no viaja («no se sabe») y lo ya leído se queda. Sin `sinTarjeta`, la forma de hoy.
    return { ...modalidad, ...(await avisoDeLaPruebaSinTarjeta(sub)) }
  } catch (error) {
    logger.warn('onboarding: no se pudo leer la modalidad de la prueba; se omite', {
      organizationId,
      error: error instanceof Error ? error.message : String(error),
    })
    return {}
  }
}

/** El tier del negocio es el CONCEDIDO (sale del precio cobrado); sin dato, el pedido. */
const tierDe = (featureCode: string, pedido: 'PRO' | 'PREMIUM'): 'PRO' | 'PREMIUM' =>
  featureCode === 'PLAN_PREMIUM' ? 'PREMIUM' : featureCode === 'PLAN_PRO' ? 'PRO' : pedido

/**
 * POST /api/v1/onboarding/organizations/:organizationId/v2/complete
 *
 * Completes V2 onboarding — creates venue from v2SetupData
 * Uses same optimistic-locking pattern as v1 to prevent double venue creation.
 */
export async function completeV2Onboarding(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { organizationId } = req.params
    const authContext = (req as any).authContext

    if (!authContext || !authContext.userId) {
      throw new BadRequestError('User authentication required')
    }

    // Locale for transactional emails, captured from the wizard's active i18n
    // language. Defaults to 'es'. Persisted onto the venue below so the plan
    // confirmation email (and later lifecycle crons) pick up the right locale.
    const language = req.body?.language === 'en' ? 'en' : 'es'

    // Extract and validate v2 setup data
    const { progress, businessInfo, bankInfo, identityInfo, entityInfo } =
      await onboardingProgressService.getV2SetupDataForCompletion(organizationId)

    // HARD GATE: when the venue base subscription feature is on, the plan step is
    // mandatory — onboarding cannot complete without it. Paid tiers (PRO/PREMIUM)
    // additionally require a payment method; FREE completes without a card (the
    // venue simply stays on the Free plan, no base subscription is created).
    // Old payloads have no `tier` — parseV2Plan defaults them to PRO (back-compat).
    const planEnabled = requiresBaseSubscriptionPlan()
    const planData = onboardingProgressService.parseV2Plan(progress.v2SetupData)
    // Planes libres D2-0: la prueba sin tarjeta ya terminó el alta (sin paso del plan): «Entrar a Avoqado» entra, no pide el plan.
    const yaTerminada =
      planEnabled && !planData
        ? await sucursalDeAltaTerminada(organizationId, !!(progress as { completedAt?: Date | null }).completedAt)
        : null
    if (yaTerminada) {
      await guardarIdiomaDeLaPantalla(req, yaTerminada.id)
      await renovarSesionConLaSucursal(req, res, yaTerminada.id)
      res.status(200).json({
        success: true,
        message: 'Setup already completed',
        venue: yaTerminada,
        ...(await modalidadDelAlta(organizationId)),
      })
      return
    }
    if (planEnabled && !planData) {
      // A wizard that HAS the plan step never reaches this line — it cannot advance
      // past it without producing planData. Arriving here therefore means the client
      // never rendered the step, i.e. the frontend build is missing
      // VITE_ENABLE_VENUE_BASE_SUBSCRIPTION while this backend requires a plan.
      // Logged at error level ON PURPOSE: as a plain 400 this was indistinguishable
      // from ordinary field validation and went unnoticed for two months.
      logger.error(
        '🚨 ONBOARDING FUNNEL BLOCKED: backend requires a base-subscription plan but the wizard submitted none. ' +
          'This is almost certainly a feature-flag mismatch — ENABLE_VENUE_BASE_SUBSCRIPTION is ON here while the ' +
          'deployed dashboard was built WITHOUT VITE_ENABLE_VENUE_BASE_SUBSCRIPTION=true, so the plan step is absent ' +
          'and NO organization can finish onboarding. Flip both together, or turn this one off.',
        { organizationId, savedSteps: Object.keys((progress.v2SetupData as Record<string, unknown>) ?? {}) },
      )
      throw new BadRequestError('Falta elegir tu plan. Completa el paso de plan para terminar.')
    }
    // Planes editables (B2): un alta ya cobrada SIN tarjeta (plan raíz `sinTarjeta`, alta ACTIVE) no trae método de pago y no lo necesita.
    const altaActivaSinTarjeta = planData?.sinTarjeta === true && progress.planActivationStatus === PLAN_ACTIVATION_STATUS.ACTIVE
    if (planEnabled && planData && planData.tier !== 'FREE' && !planData.paymentMethodId && !altaActivaSinTarjeta) {
      throw new BadRequestError('Falta el método de pago del plan. Completa el paso de plan para terminar.')
    }
    // 🔴 Plan Básico: sólo es la prueba de Pro mensual sin pagar hoy (el paso del plan ya lo valida al guardar).
    if (planData?.basicPlan && (planData.tier !== 'PRO' || planData.interval !== 'monthly' || planData.payNow)) {
      throw new BadRequestError(onboardingProgressService.MENSAJE_BASIC_PLAN_INVALIDO, 'BASIC_PLAN_INVALID')
    }

    // 🔴 CONSENTIMIENTO OBLIGATORIO (spec § 3.7). Hasta hoy la finalización NO lo verificaba:
    // se podía terminar un alta sin haber aceptado términos ni aviso de privacidad, y entonces
    // no queda evidencia de qué aceptó el cliente ni cuándo.
    // Va ANTES del lock: rechazar después dejaría el alta marcada como completada.
    if (!progress.termsAcceptedAt) {
      throw new BadRequestError('Acepta los términos y el aviso de privacidad para terminar', 'TERMS_NOT_ACCEPTED')
    }

    // 🔴 COBRO EN CURSO. Si `activate-plan` tiene un lease vivo, terminar aquí tomaría el lock y
    // el carril legacy de abajo intentaría cobrar EN PARALELO con el que ya está en vuelo.
    // Tampoco se toma el lock: se responde 409 y el cliente reintenta. 🔴 Sólo con el lease VIVO (Codex R3): un cobro
    // dudoso deja IN_PROGRESS con su lease, y al vencer el reintento TIENE que poder entrar — si no, el alta queda atorada
    // para siempre. Entrar es seguro: la regla ve en Stripe lo que ya se cobró y lo entrega en vez de cobrar otra vez.
    if (
      progress.planActivationStatus === PLAN_ACTIVATION_STATUS.IN_PROGRESS &&
      progress.planActivationLeaseUntil &&
      progress.planActivationLeaseUntil > new Date()
    ) {
      throw new ConflictError('Tu pago se está confirmando. Vuelve a intentar en unos segundos.', 'PLAN_ACTIVATION_IN_PROGRESS')
    }

    // 🔴 FREE ENCIMA DE UN COBRO SIN CERRAR (revisión independiente, 26-sep). Con el lease vencido se deja entrar porque el
    // carril de pago recupera en Stripe lo que ya se cobró — pero FREE se salta Stripe entero: cerrarlo así dejaría una
    // suscripción COBRANDO en un negocio Free. Si el intento dudoso alcanzó a crear su suscripción, primero se cierra ESE
    // cobro (el dashboard lo ofrece: «Volver a comprobar» / confirmar con la tarjeta); Free no pasa por encima.
    // 🔴 Codex R13: no sólo FREE. Cualquier carril que NO sea el de pago que recupera (pago + tarjeta + sin campaña, abajo)
    // cierra el alta sin mirar Stripe: con una campaña reclamada el carril de pago se salta, y sin tarjeta nunca entra.
    const vaAlCarrilQueRecupera =
      planEnabled && !!planData && planData.tier !== 'FREE' && !!planData.paymentMethodId && !progress.launchCampaignId
    if (
      !vaAlCarrilQueRecupera &&
      progress.planActivationStatus === PLAN_ACTIVATION_STATUS.IN_PROGRESS &&
      // Codex R12: también sin id guardado (la respuesta de Stripe se perdió antes de guardarlo): se busca en Stripe.
      (await planActivationService.hayCobroDelAltaSinCerrar({
        organizationId,
        planActivationStatus: progress.planActivationStatus,
        planActivationAttempt: progress.planActivationAttempt,
        planStripeSubscriptionId: progress.planStripeSubscriptionId,
        planOfferVersionNumber: progress.planOfferVersionNumber,
      }))
    ) {
      throw new ConflictError(
        'Tienes un pago de plan sin confirmar. Confírmalo antes de terminar tu alta: no se te cobrará dos veces.',
        'PLAN_CHARGE_PENDING',
      )
    }

    // Si `activate-plan` YA cobró, el bloque de Stripe y el correo de abajo se saltan: ese
    // camino ya cobró, ya escribió el plan del local y ya mandó su propio correo.
    const planYaCobrado = progress.planActivationStatus === PLAN_ACTIVATION_STATUS.ACTIVE

    // 🔴 H0 (28-oct): con el plan ya cobrado, el cierre es el MISMO que hace el cobro por su cuenta (`terminarAltaCobrada`):
    // progreso, negocio y organización en una sola transacción. Antes este botón era el ÚNICO que terminaba el alta, y quien
    // pagaba y cerraba la página se quedaba fuera del POS. Sin negocio (no debería pasar: el cobro lo crea) sigue el carril
    // de siempre, que lo crea.
    if (planYaCobrado) {
      const cierre = await terminarAltaCobrada(organizationId, { via: 'navegador', staffId: authContext.userId, language })
      if (cierre.estado !== 'NADA') {
        await renovarSesionConLaSucursal(req, res, cierre.venue.id)
        res.status(cierre.estado === 'TERMINADA' ? 201 : 200).json({
          success: true,
          message: cierre.estado === 'TERMINADA' ? 'Setup completed successfully' : 'Setup already completed',
          venue: cierre.venue,
          ...(await modalidadDelAlta(organizationId)),
        })
        return
      }
      if (cierre.motivo !== 'SIN_NEGOCIO') {
        throw new ConflictError('Tu registro se está terminando. Vuelve a intentar en unos segundos.', 'PLAN_ACTIVATION_IN_PROGRESS')
      }
    }

    // 🔴 Planes editables (B2): con una versión del editor el alta larga ya no cobra (el cobro es `activate-plan`, con su comprobante).
    // Va ANTES del candado optimista: no marca `completedAt`, no crea ni activa el negocio y no llama a Stripe. Sólo se lee la oferta
    // cuando este carril cobraría; si esa lectura falla, falla cerrada (nunca se cobra por el carril viejo con la oferta ilegible).
    // 🔴 Codex b2-code r3 R3-3 (la regla única): salvo si hay un cobro anterior sin cerrar. Recuperar lo ya cobrado nunca se frena: con
    // la oferta ilegible y ese cobro, el camino de hoy (B1), que lo ve en la regla común y lo entrega. El 503 «No se cobró nada» sólo
    // sin cobro anterior.
    const esteCarrilCobraria =
      planEnabled && !planYaCobrado && !progress.launchCampaignId && !!planData && planData.tier !== 'FREE' && !!planData.paymentMethodId
    let versionDelEditor: OfertaVigente | null = null
    if (esteCarrilCobraria) {
      try {
        versionDelEditor = await versionQueCobra()
      } catch (error) {
        const cobroSinCerrar =
          progress.planActivationStatus === PLAN_ACTIVATION_STATUS.IN_PROGRESS &&
          (await planActivationService.hayCobroDelAltaSinCerrar({
            organizationId,
            planActivationStatus: progress.planActivationStatus,
            planActivationAttempt: progress.planActivationAttempt,
            planStripeSubscriptionId: progress.planStripeSubscriptionId,
            planOfferVersionNumber: progress.planOfferVersionNumber,
          }))
        if (!cobroSinCerrar) throw error
        logger.warn('[ONBOARDING] V2 complete: no se pudo leer la oferta y hay un cobro anterior sin cerrar; se recupera como hoy', {
          organizationId,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    if (versionDelEditor) {
      // Un intento anterior pudo cobrar (IN_PROGRESS con el lease vencido): decir «no se cobró nada» sería falso. Se responde lo mismo
      // que el resto de los carriles ante un cobro sin cerrar.
      if (
        progress.planActivationStatus === PLAN_ACTIVATION_STATUS.IN_PROGRESS &&
        (await planActivationService.hayCobroDelAltaSinCerrar({
          organizationId,
          planActivationStatus: progress.planActivationStatus,
          planActivationAttempt: progress.planActivationAttempt,
          planStripeSubscriptionId: progress.planStripeSubscriptionId,
          planOfferVersionNumber: progress.planOfferVersionNumber,
        }))
      ) {
        throw new ConflictError(
          'Tienes un pago de plan sin confirmar. Confírmalo antes de terminar tu alta: no se te cobrará dos veces.',
          'PLAN_CHARGE_PENDING',
        )
      }
      throw new ConflictError(
        'Esta forma de contratar ya no está disponible. Recarga la página para elegir tu plan. No se te cobró nada.',
        'PLAN_FLOW_RETIRED',
      )
    }

    // OPTIMISTIC LOCKING: Atomically mark as completing BEFORE creating venue
    // This prevents race condition where double-click creates 2 venues
    const lockResult = await prisma.$transaction(async tx => {
      // Shared with hybrid acceptance; covers every venue checked by the organization guard.
      await tx.$queryRaw`SELECT id FROM "Organization" WHERE id = ${organizationId} FOR UPDATE`
      await assertHybridOnboardingPurchase(organizationId, planData?.hybridPurchaseId, tx)
      return tx.onboardingProgress.updateMany({
        where: candadoSiElCobroNoSeMovio(organizationId, progress),
        data: { completedAt: new Date(), currentStep: 7 },
      })
    })

    // Otra petición tiene el candado, terminó el alta o movió el cobro desde nuestra lectura.
    if (lockResult.count === 0) {
      await exigirAltaTerminada(organizationId)
      // La sucursal del alta es la primera (como `terminarAltaCobrada`); sin orden, con varias, podía salir otra (Codex D2 código r5 #2).
      const existingVenue = await prisma.venue.findFirst({
        where: { organizationId },
        select: { id: true, slug: true, name: true, status: true },
        orderBy: { createdAt: 'asc' },
      })

      if (existingVenue) {
        logger.info(
          `⚠️ V2 Onboarding already completed (race condition prevented) for organization ${organizationId}, returning existing venue ${existingVenue.id}`,
        )
        // Codex D2 código r4 #3: el barrido pudo cerrar el alta pagada con su compra mientras «Todo listo» seguía abierta.
        await guardarIdiomaDeLaPantalla(req, existingVenue.id)
        await renovarSesionConLaSucursal(req, res, existingVenue.id)
        res.status(200).json({
          success: true,
          message: 'Setup already completed',
          venue: existingVenue,
          ...(await modalidadDelAlta(organizationId)),
        })
        return
      }

      throw new ConflictError('Tu registro se está terminando. Vuelve a intentar en unos segundos.', 'PLAN_ACTIVATION_IN_PROGRESS')
    }

    logger.info(`🔒 Acquired V2 onboarding lock for organization ${organizationId}`)

    // Prepare venue creation input (V2 is always REAL, no demo mode).
    // `businessInfo.name` is no longer defaulted upstream (that default made the
    // provisional-venue guard unreachable — see getV2SetupDataForCompletion). A
    // completion with no business name means a broken wizard state; fall back to a
    // placeholder here rather than stranding the user on an unslugifiable name.
    const venueInput: venueCreationService.CreateVenueInput = {
      organizationId,
      userId: authContext.userId,
      onboardingType: 'REAL',
      businessInfo: { ...businessInfo, name: businessInfo.name?.trim() || 'Mi Negocio' },
      paymentInfo: bankInfo?.clabe
        ? {
            clabe: bankInfo.clabe,
            bankName: bankInfo.bankName || '',
            accountHolder: bankInfo.accountHolder || '',
          }
        : undefined,
      selectedFeatures: [],
    }

    // Idempotency: a "provisional" venue may already exist if the user
    // reached Steps 8 or 9 (ensureVenueForOnboarding created one). In that
    // case skip the create call entirely and just transition status —
    // creating a SECOND venue here would surface as a duplicate to the user.
    let result: Awaited<ReturnType<typeof venueCreationService.createVenueFromOnboarding>>
    const existingVenue = await prisma.venue.findFirst({
      where: { organizationId },
      select: { id: true, slug: true, status: true },
      orderBy: { createdAt: 'asc' },
    })

    if (existingVenue) {
      logger.info(`V2 completion: reusing provisional venue ${existingVenue.id} (was ${existingVenue.status})`)
      // The provisional venue was created from whatever the wizard had at that
      // moment — typically nothing. Re-apply the full business info BEFORE flipping
      // status, otherwise everything the user typed after Step 2 is lost (this is
      // why venues shipped named "Mi Negocio" with an empty address).
      await venueCreationService.applyBusinessInfoToVenue(existingVenue.id, venueInput.businessInfo, authContext.userId).catch(err => {
        // Never block completion on the rehydration — the venue already exists.
        logger.error(`V2 completion: failed to apply business info to venue ${existingVenue.id}`, err)
      })

      // Transition out of ONBOARDING. ACTIVE if no KYC requirement was uploaded
      // mid-flow; otherwise PENDING_ACTIVATION (matches createVenueFromOnboarding
      // logic). For V2 today we leave it ONBOARDING-ish via ACTIVE since KYC is
      // an out-of-band upload.
      const nextStatus = existingVenue.status === 'ONBOARDING' ? 'ACTIVE' : existingVenue.status
      const updated = await prisma.venue.update({
        where: { id: existingVenue.id },
        data: { status: nextStatus },
      })
      result = { venue: updated, kycStatus: 'NOT_SUBMITTED', emailSent: false } as any
    } else {
      try {
        result = await venueCreationService.createVenueFromOnboarding(venueInput)
      } catch (venueError) {
        logger.error(`❌ V2 Venue creation failed for organization ${organizationId} - rolling back lock`, venueError)
        await prisma.onboardingProgress.update({
          where: { organizationId },
          data: { completedAt: null },
        })
        throw venueError
      }
    }

    // Persist identity info (RFC, legalName, commercialName) from onboarding steps,
    // plus the email locale captured from the wizard. `language` is always set so
    // the plan confirmation email below resolves the correct locale.
    const venueUpdateData: Record<string, any> = { language }
    if (identityInfo?.rfc) venueUpdateData.rfc = identityInfo.rfc
    if (entityInfo?.commercialName) venueUpdateData.legalName = entityInfo.commercialName
    else if (identityInfo?.legalFirstName && identityInfo?.legalLastName) {
      venueUpdateData.legalName = `${identityInfo.legalFirstName} ${identityInfo.legalLastName}`
    }

    if (Object.keys(venueUpdateData).length > 0) {
      await prisma.venue.update({
        where: { id: result.venue.id },
        data: venueUpdateData,
      })
    }

    // Create the base-plan subscription in Stripe (PLAN_PRO or PLAN_PREMIUM,
    // per the tier chosen in the wizard). FREE skips this entirely — no base
    // subscription, the venue resolves as Free. The hard gate above already
    // guaranteed a paymentMethodId for paid tiers when the feature is enabled.
    // Un fallo sin cobro puede terminar en Gratis; un cobro anterior o incierto debe quedar recuperable.
    // 🔴 Quien trae una CAMPAÑA reclamada NO se cobra por aquí (auditoría de Codex, 18-sep).
    // Este carril aplica la promoción legacy de $694.84 y no sabe nada de la ficha de campaña: si
    // cobrara, el negocio que llegó por el anuncio de $22 pagaría otro precio y su redención
    // quedaría sin aplicar. Ese cobro le toca a `activate-plan`, que sí lee la oferta, aparta el
    // cupo y libera el lugar si el banco rechaza.
    const traeCampanaReclamada = Boolean(progress.launchCampaignId)
    // Si este cierre manda el correo de confirmación del plan (la bienvenida con precio). Ver la bienvenida genérica abajo.
    let correoDelPlanEnviado = false
    if (planEnabled && !planYaCobrado && !traeCampanaReclamada && planData && planData.tier !== 'FREE' && planData.paymentMethodId) {
      // The guard above already excluded FREE; name the paid tier once so neither the coupon
      // decision nor the price lookup below has to re-derive it.
      const paidTier = planData.tier === 'PREMIUM' ? ('PREMIUM' as const) : ('PRO' as const)
      const tierCode = paidTier === 'PREMIUM' ? ('PLAN_PREMIUM' as const) : ('PLAN_PRO' as const)
      // The $599×3 intro promo is a PRO-monthly-pay-now-only commercial offer.
      // Its shape lives in planPricing.constants.ts (LEGACY_INTRO_OFFER), the single source that
      // mirrors the Stripe coupon seeded by scripts/seed-plan-pro.ts.
      const introPromo = isLegacyIntroEligible(paidTier, planData.interval, planData.payNow)
      // La regla común autoriza el cobro y la entrega escribe el acceso. `intentoCobrar` sólo describe esta petición;
      // un cobro anterior o reusado sigue pendiente hasta que la entrega termine, aunque aquí no se cobre otra vez.
      let intentoCobrar = false
      let cobroSinEntregar =
        progress.planActivationStatus === PLAN_ACTIVATION_STATUS.IN_PROGRESS || Boolean(progress.planStripeSubscriptionId)
      try {
        const venueRecord = await prisma.venue.findUnique({
          where: { id: result.venue.id },
          select: { id: true, name: true, slug: true, email: true, timezone: true },
        })
        const customerId = await getOrCreateStripeCustomer(
          result.venue.id,
          venueRecord?.email || `venue-${result.venue.slug}@avoqado.io`,
          venueRecord?.name || result.venue.name,
          venueRecord?.name || result.venue.name,
          result.venue.slug,
        )
        const { venue } = result
        // Comprobado en el `if` de arriba; se fija aquí porque dentro de la función que recibe la regla se pierde.
        const paymentMethodId = planData.paymentMethodId
        const cobro = await autorizarObligacionNueva(
          venue.id,
          customerId,
          { tipo: 'PLAN', tier: paidTier },
          async () => {
            // Codex b2-code #1 y r5 A: una versión publicada en medio → 409; la relectura fallida → 503 marcado (ver el `catch`).
            const opcionesDelPrecio = { soloSinVersionDelEditor: true, marcarLaLecturaFallida: true }
            const { priceId } = await resolverPrecioDelPlan(tierCode, planData.interval, opcionesDelPrecio)
            return createPlanSubscription({
              // «Pudo cobrarse» empieza justo antes del POST, no al entrar aquí (Codex C15).
              antesDeCobrar: () => {
                intentoCobrar = true
              },
              venueId: venue.id,
              customerId,
              paymentMethodId,
              tierCode,
              interval: planData.interval,
              priceId,
              trialPeriodDays: planData.payNow ? 0 : TRIAL_DAYS,
              coupon: introPromo ? LEGACY_INTRO_OFFER.couponId : undefined,
              // 🔴 Sin esta llave, una petición perdida en la red y reintentada crea DOS suscripciones
              // y DOS cobros: es lo único que vuelve segura la política de reintentos de Stripe. Es
              // estable por organización a propósito — el reintento del MISMO alta tiene que reusar el
              // cobro, no estrenar uno. (Auditoría de Codex, 18-sep.)
              idempotencyKey: `onboarding-complete:${organizationId}`,
              // Planes editables F2 (Task 9): sin cotización, entra con la vigente leída directo al crear.
              planFeaturesVersion: await versionDeFuncionesVigente(),
              // Plan Básico: la prueba termina sola sin cobrar, sólo en ESTE create (un reuso devuelve la suscripción tal cual).
              ...(planData.basicPlan ? { cancelAtTrialEnd: true } : {}),
              // 🔴 FUGA DE DINERO CERRADA (spec § 3.7). Sin esto, una tarjeta RECHAZADA crea la
              // suscripción `incomplete` y el `upsert` de `createPlanSubscription` deja igualmente
              // `VenueFeature.active = true`: el negocio se lleva el plan de pago sin haber pagado,
              // hasta que llegue —o no— el webhook. Con `error_if_incomplete` Stripe responde 402
              // y NO crea nada.
              // Sólo aplica pagando hoy: con prueba gratis no hay primer cobro que pueda fallar, y
              // mandarlo con `trial_period_days > 0` no tiene sentido.
              ...(planData.payNow ? { paymentBehavior: 'error_if_incomplete' as const } : {}),
              venueName: venue.name,
              venueSlug: venue.slug,
              // 🔴 Codex C4: el rastro del cargo se guarda en el instante siguiente, como en `activatePlan`: el siguiente
              // intento (este mismo carril o `activate-plan`) recupera la suscripción por su id y no cobra otra vez.
              alCrearEnStripe: async (subId: string) => {
                await prisma.onboardingProgress.updateMany({ where: { organizationId }, data: { planStripeSubscriptionId: subId } })
              },
            })
          },
          { desdeElAlta: true },
        )
        // Fuera del candado de la regla (la entrega toma el mismo): ve las dos filas de plan y deriva el tier del precio.
        // Si falla o NO concede, el cargo ya ocurrió: lo trata el `catch` como cobro en curso (Codex C5).
        cobroSinEntregar = true
        const concedido = await entregarSuscripcionDePlan({
          venueId: venue.id,
          subscriptionId: cobro.subscriptionId,
          detectedBy: 'onboarding.completeV2',
        })
        if (!concedido) throw new Error(`la suscripción cobrada ${cobro.subscriptionId} no se pudo conceder (conflicto)`)
        await marcarPlanCobrado(organizationId, cobro.subscriptionId)
        // Planes libres (Codex b1d r9 #1): sólo sin contratos nuevos; con la marca, su tier ya lo dejó la entrega (condición en la escritura).
        await prisma.venue.updateMany({
          where: { id: result.venue.id, conContratosNuevos: false },
          data: { planTier: tierDe(concedido.featureCode, paidTier) },
        })

        // Send the plan confirmation email (non-blocking). The venue's `language`
        // was persisted above, so the resolver returns the right locale. A null
        // recipient or any email/Stripe hiccup must never break onboarding.
        // 🔴 Sin `await`, como el correo de `activatePlan`: leer la fecha de Stripe (con sus reintentos) o mandar el correo
        // detenía la respuesta, la marca final y la sesión de un alta YA cobrada (Codex r3, 20-oct).
        correoDelPlanEnviado = true
        void (async () => {
          try {
            const target = await resolvePlanNotificationTarget(result.venue.id)
            if (target.email) {
              // IVA-inclusive gross amounts: PRO $999/mo · $9,990/yr — PREMIUM $1,699/mo · $16,990/yr.
              // Single source: planPricing.constants.ts (mirrors the seeded Stripe prices).
              const grossCents = STANDARD_PLAN_GROSS_CENTS[paidTier][planData.interval]
              // 🔴 La fecha la da Stripe (`current_period_end`: fin de la prueba, o la siguiente renovación), no «hoy + 30
              // días» ni «+ 365»: un mensual pagado el 20-oct renueva el 20-nov y el correo decía 19-nov (20-oct-2026).
              // Sin la fecha de Stripe no se inventa una: el correo no sale (el alta ya terminó y el plan está cobrado).
              const real = await retrievePlanSubscription(cobro.subscriptionId)
              const firstChargeDate = real.currentPeriodEnd
              // 🔴 Plan Básico: el correo describe la modalidad REAL (de Stripe), no la pedida.
              const terminaSinCobro = real.status === 'trialing' && real.cancelAtPeriodEnd === true
              if (!firstChargeDate) {
                logger.warn('[ONBOARDING] V2 complete: plan confirmation email skipped (Stripe did not return current_period_end)', {
                  organizationId,
                  subscriptionId: cobro.subscriptionId,
                })
              }
              if (firstChargeDate)
                await emailService.sendPlanConfirmationEmail(target.email, {
                  locale: target.locale,
                  venueName: target.venueName,
                  planName: (await nombresDeLosPlanes())[paidTier],
                  ...(real.trialDays !== undefined ? { trialDays: real.trialDays } : {}),
                  payNow: planData.payNow,
                  interval: planData.interval,
                  firstChargeDate,
                  timeZone: venueRecord?.timezone,
                  firstChargeAmountCents: grossCents,
                  introAmountCents: introPromo ? LEGACY_INTRO_OFFER.introMonthlyCents : undefined,
                  // 🔴 El siguiente cobro de un `INTRO_PRO_3M` son $694.84, no $1,158.84. Sin esta
                  // línea el correo del camino viejo seguiría prometiendo el precio de lista en la
                  // renovación, aunque §3.8 arregle el campo en la plantilla.
                  nextChargeAmountCents: introPromo ? LEGACY_INTRO_OFFER.introMonthlyCents : grossCents,
                  billingPortalUrl: billingPageUrl(result.venue.slug),
                  ...(terminaSinCobro
                    ? // B2 Task 9: el Básico pasa por `basicoDeLaBienvenida` (con una versión del editor ya no se ofrece).
                      { trialEndsFree: true, ...(await basicoDeLaBienvenida()) }
                    : {}),
                })
            } else {
              logger.warn(`No notification recipient for venue ${result.venue.id}; skipping plan confirmation email`)
            }
          } catch (mailErr) {
            logger.error(`⚠️ Plan confirmation email failed for venue ${result.venue.id}`, mailErr)
          }
        })()
      } catch (planErr) {
        // R0 ronda 5 (Codex): el negocio se borró mientras se creaba su cliente de Stripe. Eso NO es un
        // tropiezo de Stripe: no hay negocio que dar por terminado. Se suelta la marca y se propaga.
        if (planErr instanceof AppError && planErr.code === 'VENUE_NOT_FOUND') {
          await prisma.onboardingProgress.updateMany({
            where: { organizationId, completedAt: { not: null } },
            data: { completedAt: null },
          })
          throw planErr
        }
        // Codex b2-code #1: la relectura del precio vio una versión del editor publicada en medio. Nada se cobró en esta petición ni
        // quedó un cobro anterior por entregar: se suelta la marca y sale el 409 (sin terminar el alta ni renovar la sesión). La
        // siguiente petición entra por la compuerta, que ya ve la versión. Con un cobro anterior posible, el camino de hoy (abajo).
        // 🔴 Codex b2-code r4 #10 / r5 A: igual si esa relectura no pudo leer la oferta, por la razón que sea (marcada en su origen:
        // `LecturaDeLaOfertaFallida`, la misma clase que T3-3): 503 que se puede reintentar, nunca un 201 en Gratis que suelta en
        // silencio el plan elegido. El 503 de una llave sin precio en Stripe (B0) y los rechazos de la regla común siguen como hoy
        // (abajo).
        if (
          !intentoCobrar &&
          !cobroSinEntregar &&
          planErr instanceof AppError &&
          (planErr.code === 'OFFER_CHANGED' || planErr instanceof LecturaDeLaOfertaFallida)
        ) {
          await prisma.onboardingProgress.updateMany({
            where: { organizationId, completedAt: { not: null } },
            data: { completedAt: null },
          })
          throw planErr
        }
        const vivas = (planErr as { code?: string; suscripciones?: string[] })?.suscripciones
        if (!intentoCobrar && planErr instanceof AppError && planErr.code === 'PLAN_YA_CONTRATADO' && vivas?.length === 1) {
          // La regla no dejó cobrar porque el negocio YA tiene su plan cobrando —el reintento de esta misma alta, o lo
          // pagó por el dashboard—: ése es su plan, se entrega y el alta termina sin cobrar encima. Si la entrega falla o
          // no concede, la misma salida que un cobro dudoso: nunca una marca temprana sin salida (Codex C5).
          let recuperado: Awaited<ReturnType<typeof entregarSuscripcionDePlan>> = null
          try {
            recuperado = await entregarSuscripcionDePlan({
              venueId: result.venue.id,
              subscriptionId: vivas[0],
              detectedBy: 'onboarding.completeV2',
            })
          } catch (error) {
            logger.error(`🚨 V2 completion: no se pudo entregar el plan que ya cobraba (${vivas[0]})`, error)
          }
          if (!recuperado) await dejarCobroEnCurso(organizationId)
          await marcarPlanCobrado(organizationId, vivas[0])
          // Planes libres (Codex b1d r9 #1): sólo sin contratos nuevos (condición en la escritura), como arriba.
          await prisma.venue.updateMany({
            where: { id: result.venue.id, conContratosNuevos: false },
            data: { planTier: tierDe(recuperado!.featureCode, paidTier) },
          })
          logger.warn(`⚠️ V2 completion: el negocio ya tenía un plan cobrando (${vivas[0]}); se entregó sin cobrar otra vez`)
        } else if (!intentoCobrar && !cobroSinEntregar) {
          // La regla no dejó cobrar por otra razón (otra compra en curso, algo que no reconoce): no hubo cargo.
          logger.error(`⚠️ ${tierCode}: la regla común no dejó cobrar al terminar el alta de ${result.venue.id}`, planErr)
        } else if (!cobroSinEntregar && planActivationService.esErrorDeTarjeta(planErr)) {
          // El banco rechazó: no hubo cobro. El negocio queda en Gratis, como siempre.
          logger.error(`⚠️ ${tierCode} subscription declined for venue ${result.venue.id}`, planErr)
        } else {
          // 🔴 Resultado DESCONOCIDO (Stripe no contestó, la entrega falló o no concedió): el cargo pudo ocurrir. Dar el alta
          // por terminada lo dejaría cobrado sin acceso. Ver `dejarCobroEnCurso`.
          logger.error(`🚨 ${tierCode}: resultado desconocido al cobrar el alta de ${result.venue.id} — NO se da por terminada`, planErr)
          await dejarCobroEnCurso(organizationId)
        }
      }
    }

    // La bienvenida del alta corta. El negocio provisional ya no la manda (antes de la tarjeta el cliente creía que había
    // terminado), así que se da aquí cuando este cierre NO llevó el correo del plan: ni lo cobró `activate-plan` ni lo
    // mandó el bloque de arriba (Enterprise, compra híbrida, Gratis, banco que rechazó, cobro anterior recuperado).
    // Se mide por el correo que de verdad salió, no por las condiciones de entrada al cobro (Codex r1 y r2, 27-oct).
    if (existingVenue && !planYaCobrado && !correoDelPlanEnviado) {
      void resolvePlanNotificationTarget(result.venue.id)
        .then(target =>
          target.email
            ? resendService.sendOnboardingWelcomeEmail({
                venueId: result.venue.id,
                ownerEmail: target.email,
                ownerFirstName: target.ownerName ?? '',
                venueName: target.venueName ?? result.venue.name,
                venueSlug: result.venue.slug,
                hasKycDocuments: false,
              })
            : false,
        )
        .catch(err => logger.error(`V2 completion: no se pudo mandar la bienvenida de ${result.venue.id}`, err))
    }

    // Mark organization as onboarding completed
    await prisma.organization.update({
      where: { id: organizationId },
      data: { onboardingCompletedAt: new Date() },
    })

    logger.info(`✅ V2 Onboarding completed for organization ${organizationId}, venue: ${result.venue.id} (${result.venue.slug})`)

    await renovarSesionConLaSucursal(req, res, result.venue.id)

    res.status(201).json({
      success: true,
      message: 'Setup completed successfully',
      venue: result.venue,
      ...(await modalidadDelAlta(organizationId)),
    })
  } catch (error) {
    logger.error('Error completing V2 onboarding:', error)
    next(error)
  }
}

/**
 * POST /api/v1/onboarding/venues/:venueId/test-payment-link
 *
 * Generates a real payment link via the venue's connected MP or Stripe Connect
 * merchant so the owner can immediately try a charge from their phone.
 * Wizard-only — gated by `ENABLE_ONBOARDING_PAYMENT_PROVIDERS` at the route layer.
 */
export async function testPaymentLink(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { venueId } = req.params
    const authContext = (req as any).authContext
    if (!authContext?.userId) throw new BadRequestError('No autenticado')

    const { amount, providerCode } = req.body
    if (!['MERCADO_PAGO', 'STRIPE'].includes(providerCode)) {
      throw new BadRequestError('providerCode debe ser MERCADO_PAGO o STRIPE')
    }

    const result = await testPaymentLinkService.createTestPaymentLink({
      venueId,
      staffId: authContext.userId,
      amount: Number(amount),
      providerCode,
    })
    res.status(200).json({ success: true, ...result })
  } catch (error) {
    next(error)
  }
}

/**
 * POST /api/v1/onboarding/venues/:venueId/plan-setup-intent
 * Returns a customer-scoped Stripe SetupIntent client_secret so the wizard's
 * plan step can collect the card via Stripe Elements. Env-gated at the route.
 */
export async function planSetupIntent(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { venueId } = req.params
    const authContext = (req as any).authContext
    if (!authContext?.userId) throw new BadRequestError('No autenticado')
    const clientSecret = await createPlanSetupIntent(venueId)
    // Nested `data` envelope to match the existing setup-intent endpoints
    // (the frontend reads `response.data.data.clientSecret`, like
    // StripePaymentMethod.tsx does for /venues/:id/setup-intent).
    res.status(200).json({ success: true, data: { clientSecret } })
  } catch (error) {
    next(error)
  }
}

// =============================================
// Lanzamiento con campañas ligeras (spec 2026-09-17)
// =============================================

/** La oferta de una campaña de lanzamiento. */
const ofertaDeCampana = z.object({
  kind: z.literal('LAUNCH'),
  code: z.string(),
  offerVersion: z.number().int().min(1),
  expectedFirstChargeCents: z.number().int().min(0),
})
/** La oferta estándar (con tarjeta). */
const ofertaEstandar = z.object({
  kind: z.literal('STANDARD'),
  expectedFirstChargeCents: z.number().int().min(0),
  // Planes editables (B2): el comprobante de la cotización. 🔴 `unknown` a propósito: con cualquier otro tipo, un cuerpo
  // de hoy con `null`, un número o un texto largo daría 400. Sólo lo revisa el servicio, y sólo con una versión del editor.
  quoteToken: z.unknown().optional(),
})
/**
 * B2 Task 6 (§16, §18): la prueba SIN tarjeta. 🔴 Sólo la reconoce `ActivatePlanSchemaConVersion`, y sólo con una versión del
 * editor (`validarActivatePlan`): sin ella, este cuerpo recibe el 400 de hoy.
 */
const ofertaSinTarjeta = z.object({
  kind: z.literal('STANDARD_SIN_TARJETA'),
  expectedFirstChargeCents: z.literal(0),
  quoteToken: z.unknown(),
})
const PAYMENT_METHOD_ID = z.string().regex(/^pm_[A-Za-z0-9]+$/)

/** El cuerpo de `activate-plan`, con el método de pago y las ofertas que acepte cada esquema (mismas llaves, mismo orden). */
const cuerpoDeActivatePlan = <M extends z.ZodTypeAny, O extends z.ZodTypeAny>(paymentMethodId: M, offer: O) =>
  z.object({
    tier: z.enum(['PRO', 'PREMIUM']),
    interval: z.enum(['monthly', 'annual']),
    payNow: z.boolean(),
    paymentMethodId,
    offer,
    language: z.enum(['es', 'en']).optional(),
    // Plan Básico: la prueba de Pro que termina sola sin cobrar. Sólo con PRO mensual sin pagar hoy.
    basicPlan: z.boolean({ invalid_type_error: 'basicPlan debe ser verdadero o falso' }).optional(),
  })

const refinarPlanBasico = (body: { basicPlan?: unknown; tier?: unknown; interval?: unknown; payNow?: unknown }, ctx: z.RefinementCtx) => {
  if (!onboardingProgressService.basicPlanValido(body)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['basicPlan'],
      message: onboardingProgressService.MENSAJE_BASIC_PLAN_INVALIDO,
      params: { code: 'BASIC_PLAN_INVALID' },
    })
  }
}

/**
 * Esquema de `POST …/v2/activate-plan` (§ 3.6).
 *
 * 🔴 `expectedFirstChargeCents` NO es el precio con el que se cobra: es la EVIDENCIA de lo que
 * la persona vio en pantalla. El servidor calcula el suyo y, si no coinciden, responde 409.
 */
export const ActivatePlanSchema = z.object({
  params: z.object({ organizationId: z.string().cuid() }),
  body: cuerpoDeActivatePlan(PAYMENT_METHOD_ID, z.discriminatedUnion('kind', [ofertaDeCampana, ofertaEstandar])).superRefine(
    refinarPlanBasico,
  ),
})

/**
 * B2 Task 6: el esquema de hoy más la prueba sin tarjeta. Con ella, `paymentMethodId` debe faltar y `payNow` ser `false`;
 * `STANDARD` y `LAUNCH` siguen con `paymentMethodId` obligatorio. Sólo se usa con una versión del editor (`validarActivatePlan`).
 */
export const ActivatePlanSchemaConVersion = z.object({
  params: z.object({ organizationId: z.string().cuid() }),
  body: cuerpoDeActivatePlan(
    PAYMENT_METHOD_ID.optional(),
    z.discriminatedUnion('kind', [ofertaDeCampana, ofertaEstandar, ofertaSinTarjeta]),
  ).superRefine((body, ctx) => {
    refinarPlanBasico(body, ctx)
    if (body.offer.kind === 'STANDARD_SIN_TARJETA') {
      if (body.paymentMethodId !== undefined) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['paymentMethodId'], message: 'La prueba sin tarjeta no lleva método de pago' })
      }
      if (body.payNow !== false) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['payNow'], message: 'La prueba sin tarjeta no se paga hoy' })
      }
    } else if (body.paymentMethodId === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['paymentMethodId'], message: 'Falta el método de pago' })
    }
  }),
})

const validarConElEsquemaDeHoy = validateRequest(ActivatePlanSchema)
const validarConVersion = validateRequest(ActivatePlanSchemaConVersion)

/**
 * La validación de `POST …/v2/activate-plan` (B2 Task 6; b2-r5 ruling 13, b2-r6 y b2-r7 regresión).
 *
 * 🔴 Primero el esquema de HOY: si pasa, sigue (un cuerpo válido de hoy ni consulta la versión). Si falla y el cuerpo no es
 * `STANDARD_SIN_TARJETA`, responde ese 400. Sólo si falla y el cuerpo ES `STANDARD_SIN_TARJETA` se consulta `versionQueCobra()`:
 * con versión del editor, valida con `ActivatePlanSchemaConVersion`; sin ella **o si la consulta falla**, el MISMO 400 que ya
 * calculó el esquema de hoy. Así, pase lo que pase, sin versión del editor ese cuerpo recibe el 400 y el cuerpo de error de hoy,
 * nunca un 5xx.
 */
export async function validarActivatePlan(req: Request, res: Response, next: NextFunction): Promise<void> {
  let errorDeHoy: unknown = undefined
  let paso = false
  await validarConElEsquemaDeHoy(req, res, (error?: unknown) => {
    if (error) errorDeHoy = error
    else paso = true
  })
  if (paso) return next()
  const oferta = (req.body as { offer?: { kind?: unknown } } | null | undefined)?.offer
  if (!oferta || typeof oferta !== 'object' || oferta.kind !== 'STANDARD_SIN_TARJETA') return next(errorDeHoy)
  let version: OfertaVigente | null
  try {
    version = await versionQueCobra()
  } catch (error) {
    logger.warn('activate-plan: no se pudo leer la oferta para validar la prueba sin tarjeta — se responde el 400 de hoy', {
      organizationId: req.params.organizationId,
      error: error instanceof Error ? error.message : String(error),
    })
    return next(errorDeHoy)
  }
  if (!version) return next(errorDeHoy)
  return validarConVersion(req, res, next)
}

/** POST /api/v1/onboarding/organizations/:organizationId/v2/activate-plan */
export async function activatePlanController(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const authContext = (req as unknown as { authContext?: { userId?: string } }).authContext
    if (!authContext?.userId) throw new BadRequestError('User authentication required')

    // 🔴 Planes editables (B2, b2-r4): el comprobante viaja APARTE de `offer`. El cierre guarda `offer` en `v2SetupData`, que
    // `GET progress` devuelve: con el comprobante adentro, ningún camino (con o sin versión) debe poder guardarlo ni devolverlo.
    const { quoteToken, ...offer } = req.body.offer as planActivationService.ActivatePlanOffer & { quoteToken?: unknown }
    const data = await planActivationService.activatePlan({
      organizationId: req.params.organizationId,
      staffId: authContext.userId,
      tier: req.body.tier,
      interval: req.body.interval,
      payNow: req.body.payNow,
      paymentMethodId: req.body.paymentMethodId,
      offer: offer as planActivationService.ActivatePlanOffer,
      quoteToken,
      language: req.body.language,
      ...(req.body.basicPlan === true ? { basicPlan: true } : {}),
    })
    res.status(200).json({ success: true, data })
  } catch (error) {
    next(error)
  }
}

/** Esquema de `GET …/v2/tarjeta-de-la-prueba` (B2 Task 6): sin cuerpo, sólo la organización. */
export const TarjetaDeLaPruebaSchema = z.object({
  params: z.object({ organizationId: z.string().cuid() }),
})

/**
 * GET /api/v1/onboarding/organizations/:organizationId/v2/tarjeta-de-la-prueba
 *
 * 🔴 B2 Task 6 (§18, b2-r8): la ventana del alta, al abrirse, pregunta qué tarjeta cobraría Stripe al terminar la prueba sin
 * tarjeta: `tarjetaQueCobraria({ customer })` en ESE momento, con el cliente del negocio (`clienteDeStripeVivo`: sin id, `null` sin
 * llamar a Stripe; borrado, `null`: el alta creará otro). Si Stripe no deja leerlo, 503 `TARJETA_NO_LEIDA` (nunca `null`). Sólo
 * informa: no escribe nada y nada lo compara al cobrar. Sin versión del editor no hay prueba sin tarjeta: 409 `OFFER_CHANGED`
 * (`VERSION`, versión 1), sin llamar a Stripe.
 */
export async function tarjetaDeLaPruebaController(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { organizationId } = req.params
    // Si leer la oferta falla, el 503 de «plan no configurado» de las compras (nunca un 500): sin oferta no hay prueba que avisar.
    let version: OfertaVigente | null
    try {
      version = await versionQueCobra()
    } catch (error) {
      logger.warn('tarjeta-de-la-prueba: no se pudo leer la oferta de planes', {
        organizationId,
        error: error instanceof Error ? error.message : String(error),
      })
      throw new AppError(MENSAJE_PLAN_NO_CONFIGURADO, 503, true, 'PLAN_NOT_CONFIGURED')
    }
    if (!version) throw ofertaCambio('VERSION', 1)
    // El negocio del alta: el mismo que elige `ensureVenueForOnboarding` (el primero de la organización), sin crearlo.
    const negocio = await prisma.venue.findFirst({
      where: { organizationId },
      select: { stripeCustomerId: true },
      orderBy: { createdAt: 'asc' },
    })
    // Sólo informa (§18). `null` («sin tarjeta») sólo sin cliente, con el cliente borrado o sin tarjeta. 🔴 Codex b2-code #5: si Stripe
    // no deja leer el cliente o su tarjeta (error o tiempo agotado), 503 TARJETA_NO_LEIDA: «no pude ver» nunca es «sin tarjeta» (el
    // cliente puede tener una guardada que Stripe cobrará). El DASHBOARD lo trata como «no se sabe» y deja el botón apagado.
    let tarjeta: Awaited<ReturnType<typeof tarjetaQueCobraria>>
    try {
      const cliente = await clienteDeStripeVivo(negocio?.stripeCustomerId ?? null)
      tarjeta = cliente ? await tarjetaQueCobraria({ customer: cliente }) : null
    } catch (error) {
      logger.warn('tarjeta-de-la-prueba: no se pudo leer en Stripe qué tarjeta cobraría; se responde 503', {
        organizationId,
        error: error instanceof Error ? error.message : String(error),
      })
      throw new AppError('No pudimos revisar tu cuenta de Stripe. Intenta en unos minutos.', 503, true, 'TARJETA_NO_LEIDA')
    }
    res
      .status(200)
      .json({ success: true, data: { tarjeta: tarjeta ? { id: tarjeta.id, brand: tarjeta.brand, last4: tarjeta.last4 } : null } })
  } catch (error) {
    next(error)
  }
}

/** Esquema de `POST …/v2/retomar-pago` (B2 Task 5): sin cuerpo, sólo la organización. */
export const RetomarPagoSchema = z.object({
  params: z.object({ organizationId: z.string().cuid() }),
})

/**
 * POST /api/v1/onboarding/organizations/:organizationId/v2/retomar-pago
 *
 * 🔴 B2 Task 5 (b2-r9 #2): «Confirmar mi pago» retoma el reto del banco del intento a medio pago aunque la oferta vigente ya no
 * tenga opciones. Sólo lee la suscripción del intento: nunca cobra, nunca anula ni crea nada en Stripe. El secreto del reto
 * sólo va a la dueña autenticada (como el 409 `PLAN_PAYMENT_REQUIRES_ACTION`), nunca a un log.
 */
export async function retomarPagoController(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const data = await planActivationService.retomarPagoDelAlta(req.params.organizationId)
    res.status(200).json({ success: true, data })
  } catch (error) {
    next(error)
  }
}

/** Planes libres B5 (E1): `POST …/v2/start-local-trial`. Sólo forma; las reglas (interruptor, oferta, plan) las decide el servicio. */
export const StartLocalTrialSchema = z.object({
  params: z.object({ organizationId: z.string().cuid({ message: 'El negocio no es válido.' }) }),
  body: z.object({
    planId: z.string({ required_error: 'Elige un plan.' }).regex(ID_DE_PLAN, 'El plan no es válido.'),
    clientKey: z
      .string({ required_error: 'Falta la llave de la petición.' })
      .min(8, 'La llave de la petición no es válida.')
      .max(120, 'La llave de la petición no es válida.')
      .regex(/^[A-Za-z0-9_-]+$/, 'La llave de la petición no es válida.'),
    ligaToken: z.string().min(1, 'La liga no es válida.').max(64, 'La liga no es válida.').optional(),
    language: z.enum(['es', 'en'], { errorMap: () => ({ message: 'El idioma no es válido.' }) }).optional(),
  }),
})

/**
 * POST /api/v1/onboarding/organizations/:organizationId/v2/start-local-trial
 *
 * Planes libres B5 (E1): la dueña termina el alta con la prueba gratis SIN tarjeta de un plan de la oferta v2. Con el interruptor
 * apagado, 409 `PLANES_LIBRES_APAGADO`. `yaExistia: true` = la prueba que el negocio ya tenía, intacta (se usa una vez).
 */
export async function startLocalTrialController(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const authContext = (req as unknown as { authContext?: { userId?: string } }).authContext
    if (!authContext?.userId) throw new BadRequestError('User authentication required')
    const { planId, clientKey, ligaToken, language } = req.body as {
      planId: string
      clientKey: string
      ligaToken?: string
      language?: 'es' | 'en'
    }
    const { contrato, yaExistia } = await empezarPruebaLocal(req.params.organizationId, authContext.userId, {
      planId,
      clientKey,
      ligaToken,
      language,
    })
    res.status(200).json({
      success: true,
      data: { yaExistia, prueba: { id: contrato.id, planId: contrato.planId, startsAt: contrato.startsAt, endsAt: contrato.endsAt } },
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Esquema de `PUT …/v2/launch-campaign` (§ 3.5): asociar una oferta a un alta que ya existe.
 * Cubre a quien ya tenía cuenta y hace clic en un anuncio.
 */
export const AttachLaunchCampaignSchema = z.object({
  params: z.object({ organizationId: z.string().cuid() }),
  body: z
    .object({
      slug: z.string().regex(LANDING_SLUG_RE).max(60).optional(),
      code: optionalLaunchCampaignCode,
      utm: utmSchema,
    })
    .refine(b => Boolean(b.slug || b.code), { message: 'Manda slug o code' }),
})

/** PUT /api/v1/onboarding/organizations/:organizationId/v2/launch-campaign */
export async function attachLaunchCampaign(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { organizationId } = req.params
    const authContext = (req as unknown as { authContext?: { userId?: string } }).authContext

    const progress = await prisma.onboardingProgress.findUnique({
      where: { organizationId },
      select: { completedAt: true, planActivationStatus: true },
    })
    if (!progress) throw new NotFoundError('No encontramos tu registro', 'ONBOARDING_NOT_FOUND')
    if (progress.completedAt) throw new ConflictError('Este registro ya terminó', 'ONBOARDING_ALREADY_COMPLETED')
    if (progress.planActivationStatus === PLAN_ACTIVATION_STATUS.ACTIVE) {
      throw new ConflictError('Este negocio ya tiene un plan activo', 'PLAN_ALREADY_ACTIVATED')
    }

    // El `slug` es lo que trae la URL del anuncio; el `code` es lo que viaja en los formularios.
    const campaign = req.body.slug
      ? await launchCampaignService.findBySlug(req.body.slug)
      : await launchCampaignService.findByCode(req.body.code)
    if (!campaign) throw new NotFoundError('Esa oferta no existe', 'LAUNCH_OFFER_NOT_FOUND')

    const vista = buildLaunchOfferView(toOfferRow(campaign), new Date(), await nombresDeLosPlanes())
    if (!vista.available) {
      throw new ConflictError('La oferta ya no está disponible', 'LAUNCH_OFFER_UNAVAILABLE', { reason: vista.unavailableReason })
    }

    await claimLaunchCampaign(organizationId, campaign.code, 'dashboard_attach', req.body.utm, authContext?.userId ?? null)
    res.status(200).json({ success: true, data: { launchOffer: vista } })
  } catch (error) {
    next(error)
  }
}
