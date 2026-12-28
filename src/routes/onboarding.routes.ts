/**
 * Onboarding Routes
 *
 * Handles multi-step onboarding wizard for new organizations
 */

import express from 'express'
import multer from 'multer'
import rateLimit from 'express-rate-limit'
import { ipDelCliente, llavePorCorreoOIp } from '../utils/clientIp'
import { validateRequest } from '../middlewares/validation'
import { limiteDiarioSiAltaConCodigo, limiteEnviosDeCodigo, limiteIntentosDeCodigo } from '../middlewares/limitesDeCodigo'
import { authenticateTokenMiddleware } from '../middlewares/authenticateToken.middleware'
import { requireOnboardingOrgOwner, requireOnboardingVenueOwner } from '../middlewares/requireOnboardingOrgOwner.middleware'
import * as onboardingController from '../controllers/onboarding.controller'
import { preserveContext } from '@/observability/preserveContext'
import {
  SignupSchema,
  StartOnboardingSchema,
  GetOnboardingProgressSchema,
  UpdateStep1Schema,
  UpdateStep2Schema,
  UpdateStep3Schema,
  UpdateStep4Schema,
  UpdateStep5Schema,
  UpdateStep6Schema,
  UpdateStep7Schema,
  UpdateStep8Schema,
  CompleteOnboardingSchema,
  GetMenuTemplateSchema,
  V2StepParamsSchema,
  V2AcceptTermsSchema,
  V2CompleteSchema,
} from '../schemas/onboarding.schema'

const router = express.Router()

// Rate limiters for security (FAANG best practices)
// More permissive in development for easier testing
const isDevelopment = process.env.NODE_ENV !== 'production'

const signupRateLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: isDevelopment ? 100 : 3, // Dev: 100/hour, Prod: 3/hour
  // Con `message` en JSON: en texto plano el panel sólo decía «No se pudo crear la cuenta»
  message: {
    success: false,
    code: 'DEMASIADOS_INTENTOS',
    message: 'Demasiados intentos de crear una cuenta con este correo. Espera una hora y vuelve a intentarlo.',
  },
  standardHeaders: true,
  legacyHeaders: false,
  // 🔴 S14: era `req.ip`, que en producción es SIEMPRE un borde de Cloudflare compartido por
  // todos los visitantes de la región — o sea 3 altas por hora PARA TODOS. Ver `utils/clientIp`.
  keyGenerator: llavePorCorreoOIp,
})

const emailStatusRateLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: isDevelopment ? 100 : 5, // Dev: 100/min, Prod: 5/min
  message: 'Too many email status checks. Please try again later.',
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: req => ipDelCliente(req) || 'desconocida',
})

/**
 * @openapi
 * /api/v1/onboarding/signup:
 *   post:
 *     tags: [Onboarding]
 *     summary: Create new user account
 *     description: Creates a new user account with organization (no authentication required)
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [email, password, firstName, lastName, organizationName]
 *             properties:
 *               email: { type: string, format: email }
 *               password: { type: string, minLength: 8 }
 *               firstName: { type: string }
 *               lastName: { type: string }
 *               organizationName: { type: string }
 *     responses:
 *       201:
 *         description: Account created successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean }
 *                 message: { type: string }
 *                 staff:
 *                   type: object
 *                   properties:
 *                     id: { type: string }
 *                     email: { type: string }
 *                     firstName: { type: string }
 *                     lastName: { type: string }
 *                     organizationId: { type: string }
 *                 organization:
 *                   type: object
 *                   properties:
 *                     id: { type: string }
 *                     name: { type: string }
 *       400:
 *         description: Validation error or email already exists
 */
router.post('/signup', signupRateLimiter, validateRequest(SignupSchema), onboardingController.signup)

/**
 * @openapi
 * /api/v1/onboarding/verify-email:
 *   post:
 *     tags: [Onboarding]
 *     summary: Verify user email with PIN code
 *     description: Verifies user email using 4-digit PIN code sent during signup
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [email, verificationCode]
 *             properties:
 *               email: { type: string, format: email }
 *               verificationCode: { type: string, pattern: '^\\d{4}$' }
 *     responses:
 *       200:
 *         description: Email verified successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean }
 *                 message: { type: string }
 *                 emailVerified: { type: boolean }
 *       400:
 *         description: Invalid or expired verification code
 */
router.post('/verify-email', limiteIntentosDeCodigo, limiteDiarioSiAltaConCodigo, onboardingController.verifyEmail)

/**
 * @openapi
 * /api/v1/onboarding/resend-verification:
 *   post:
 *     tags: [Onboarding]
 *     summary: Resend verification code
 *     description: Resends a new 4-digit verification code to the user's email
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [email]
 *             properties:
 *               email: { type: string, format: email }
 *     responses:
 *       200:
 *         description: Verification code resent successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean }
 *                 message: { type: string }
 *       400:
 *         description: Email not found or already verified
 */
router.post('/resend-verification', limiteEnviosDeCodigo, onboardingController.resendVerification)

/**
 * @openapi
 * /api/v1/onboarding/email-status:
 *   get:
 *     tags: [Onboarding]
 *     summary: Check email verification status
 *     description: Checks if an email exists and is verified (public endpoint)
 *     parameters:
 *       - in: query
 *         name: email
 *         required: true
 *         schema: { type: string, format: email }
 *         description: Email address to check
 *     responses:
 *       200:
 *         description: Email status retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 emailExists: { type: boolean }
 *                 emailVerified: { type: boolean }
 *       400:
 *         description: Email parameter is required
 */
router.get('/email-status', emailStatusRateLimiter, onboardingController.getEmailStatus)

/**
 * @openapi
 * /api/v1/onboarding/setup-intent:
 *   post:
 *     tags: [Onboarding]
 *     summary: Create SetupIntent for card validation during onboarding
 *     description: Creates a Stripe SetupIntent without a customer. The PaymentMethod will be attached to a customer when the venue is created.
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: SetupIntent created successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean }
 *                 data:
 *                   type: object
 *                   properties:
 *                     clientSecret: { type: string }
 *       401:
 *         description: Authentication required
 */
router.post('/setup-intent', authenticateTokenMiddleware, onboardingController.createSetupIntent)

// Configure multer for CSV uploads (memory storage, max 5MB)
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 5 * 1024 * 1024, // 5MB max
  },
  fileFilter: (req, file, cb) => {
    // Only accept CSV files
    if (file.mimetype === 'text/csv' || file.originalname.endsWith('.csv')) {
      cb(null, true)
    } else {
      cb(new Error('Only CSV files are allowed'))
    }
  },
})

// Configure multer for KYC document uploads (memory storage, max 10MB)
const documentUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 10 * 1024 * 1024, // 10MB max
  },
  fileFilter: (_req, file, cb) => {
    // Accept PDF, JPG, JPEG, PNG files
    const allowedMimeTypes = ['application/pdf', 'image/jpeg', 'image/jpg', 'image/png']
    if (allowedMimeTypes.includes(file.mimetype)) {
      cb(null, true)
    } else {
      cb(new Error('Only PDF, JPG, JPEG, and PNG files are allowed'))
    }
  },
})

/**
 * @openapi
 * /api/v1/onboarding/organizations/{organizationId}/start:
 *   post:
 *     tags: [Onboarding]
 *     summary: Initialize onboarding progress
 *     description: Creates or retrieves onboarding progress for an organization
 *     parameters:
 *       - in: path
 *         name: organizationId
 *         required: true
 *         schema: { type: string, format: cuid }
 *     responses:
 *       200:
 *         description: Onboarding initialized successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message: { type: string }
 *                 progress:
 *                   type: object
 *                   properties:
 *                     id: { type: string }
 *                     currentStep: { type: number }
 *                     completedSteps: { type: array, items: { type: number } }
 *                     startedAt: { type: string, format: date-time }
 */
router.post(
  '/organizations/:organizationId/start',
  authenticateTokenMiddleware,
  requireOnboardingOrgOwner,
  validateRequest(StartOnboardingSchema),
  onboardingController.startOnboarding,
)

/**
 * @openapi
 * /api/v1/onboarding/organizations/{organizationId}/progress:
 *   get:
 *     tags: [Onboarding]
 *     summary: Get current onboarding progress
 *     parameters:
 *       - in: path
 *         name: organizationId
 *         required: true
 *         schema: { type: string, format: cuid }
 *     responses:
 *       200:
 *         description: Onboarding progress retrieved
 *       404:
 *         description: Onboarding progress not found
 */
// 🔴 GANA `authenticateTokenMiddleware` Y la guarda de pertenencia (spec § 7.7). Hasta hoy esta
// ruta era PÚBLICA y devolvía `v2SetupData` entero, que incluye la CLABE del negocio: con un
// cuid de organización, cualquiera en internet la leía. El dashboard ya manda el token (vive
// dentro de `EmailVerifiedRoute`), así que el cambio no rompe al cliente desplegado.
router.get(
  '/organizations/:organizationId/progress',
  authenticateTokenMiddleware,
  validateRequest(GetOnboardingProgressSchema),
  requireOnboardingOrgOwner,
  onboardingController.getOnboardingProgress,
)

/**
 * @openapi
 * /api/v1/onboarding/organizations/{organizationId}/step/1:
 *   put:
 *     tags: [Onboarding]
 *     summary: Update Step 1 - User Info
 *     parameters:
 *       - in: path
 *         name: organizationId
 *         required: true
 *         schema: { type: string, format: cuid }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [email, firstName, lastName]
 *             properties:
 *               email: { type: string, format: email }
 *               firstName: { type: string, minLength: 1, maxLength: 50 }
 *               lastName: { type: string, minLength: 1, maxLength: 50 }
 *               phone: { type: string }
 *     responses:
 *       200:
 *         description: Step 1 completed successfully
 */
router.put(
  '/organizations/:organizationId/step/1',
  authenticateTokenMiddleware,
  requireOnboardingOrgOwner,
  validateRequest(UpdateStep1Schema),
  onboardingController.updateStep1,
)

/**
 * @openapi
 * /api/v1/onboarding/organizations/{organizationId}/step/2:
 *   put:
 *     tags: [Onboarding]
 *     summary: Update Step 2 - Onboarding Type (Demo vs Real)
 *     parameters:
 *       - in: path
 *         name: organizationId
 *         required: true
 *         schema: { type: string, format: cuid }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [onboardingType]
 *             properties:
 *               onboardingType: { type: string, enum: [DEMO, REAL] }
 *     responses:
 *       200:
 *         description: Step 2 completed successfully
 */
router.put(
  '/organizations/:organizationId/step/2',
  authenticateTokenMiddleware,
  requireOnboardingOrgOwner,
  validateRequest(UpdateStep2Schema),
  onboardingController.updateStep2,
)

/**
 * @openapi
 * /api/v1/onboarding/organizations/{organizationId}/step/3:
 *   put:
 *     tags: [Onboarding]
 *     summary: Update Step 3 - Business Info
 *     parameters:
 *       - in: path
 *         name: organizationId
 *         required: true
 *         schema: { type: string, format: cuid }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [name]
 *             properties:
 *               name: { type: string, minLength: 1, maxLength: 100 }
 *               type: { type: string }
 *               venueType: { type: string }
 *               timezone: { type: string }
 *               address: { type: string }
 *               city: { type: string }
 *               state: { type: string }
 *               country: { type: string }
 *               zipCode: { type: string }
 *               phone: { type: string }
 *               email: { type: string, format: email }
 *     responses:
 *       200:
 *         description: Step 3 completed successfully
 */
router.put(
  '/organizations/:organizationId/step/3',
  authenticateTokenMiddleware,
  requireOnboardingOrgOwner,
  validateRequest(UpdateStep3Schema),
  onboardingController.updateStep3,
)

/**
 * @openapi
 * /api/v1/onboarding/organizations/{organizationId}/step/4:
 *   put:
 *     tags: [Onboarding]
 *     summary: Update Step 4 - Menu Data (manual entry)
 *     parameters:
 *       - in: path
 *         name: organizationId
 *         required: true
 *         schema: { type: string, format: cuid }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [method]
 *             properties:
 *               method: { type: string, enum: [manual, csv] }
 *               categories:
 *                 type: array
 *                 items:
 *                   type: object
 *                   properties:
 *                     name: { type: string }
 *                     slug: { type: string }
 *                     description: { type: string }
 *               products:
 *                 type: array
 *                 items:
 *                   type: object
 *                   properties:
 *                     name: { type: string }
 *                     sku: { type: string }
 *                     description: { type: string }
 *                     price: { type: number }
 *                     type: { type: string }
 *                     categorySlug: { type: string }
 *     responses:
 *       200:
 *         description: Step 4 completed successfully
 */
router.put(
  '/organizations/:organizationId/step/4',
  authenticateTokenMiddleware,
  requireOnboardingOrgOwner,
  validateRequest(UpdateStep4Schema),
  onboardingController.updateStep4,
)

/**
 * @openapi
 * /api/v1/onboarding/organizations/{organizationId}/upload-menu-csv:
 *   post:
 *     tags: [Onboarding]
 *     summary: Upload menu CSV file (Step 4 alternative)
 *     parameters:
 *       - in: path
 *         name: organizationId
 *         required: true
 *         schema: { type: string, format: cuid }
 *     requestBody:
 *       required: true
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             properties:
 *               file:
 *                 type: string
 *                 format: binary
 *                 description: CSV file with menu data
 *     responses:
 *       200:
 *         description: CSV uploaded and validated successfully
 *       400:
 *         description: CSV validation failed
 */
router.post(
  '/organizations/:organizationId/upload-menu-csv',
  authenticateTokenMiddleware,
  requireOnboardingOrgOwner,
  preserveContext(upload.single('file')),
  onboardingController.uploadMenuCSV,
)

/**
 * @openapi
 * /api/v1/onboarding/menu-template:
 *   get:
 *     tags: [Onboarding]
 *     summary: Download CSV template for menu import
 *     parameters:
 *       - in: query
 *         name: format
 *         schema: { type: string, enum: [csv], default: csv }
 *     responses:
 *       200:
 *         description: CSV template downloaded
 *         content:
 *           text/csv:
 *             schema:
 *               type: string
 */
router.get('/menu-template', validateRequest(GetMenuTemplateSchema), onboardingController.getMenuTemplate)

/**
 * @openapi
 * /api/v1/onboarding/organizations/{organizationId}/step/5:
 *   put:
 *     tags: [Onboarding]
 *     summary: Update Step 5 - Team Invites (optional)
 *     parameters:
 *       - in: path
 *         name: organizationId
 *         required: true
 *         schema: { type: string, format: cuid }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [teamInvites]
 *             properties:
 *               teamInvites:
 *                 type: array
 *                 items:
 *                   type: object
 *                   properties:
 *                     email: { type: string, format: email }
 *                     role: { type: string }
 *     responses:
 *       200:
 *         description: Step 5 completed successfully
 */
router.put(
  '/organizations/:organizationId/step/5',
  authenticateTokenMiddleware,
  requireOnboardingOrgOwner,
  validateRequest(UpdateStep5Schema),
  onboardingController.updateStep5,
)

/**
 * @openapi
 * /api/v1/onboarding/organizations/{organizationId}/step/6:
 *   put:
 *     tags: [Onboarding]
 *     summary: Update Step 6 - Selected Premium Features
 *     parameters:
 *       - in: path
 *         name: organizationId
 *         required: true
 *         schema: { type: string, format: cuid }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               selectedFeatures:
 *                 type: array
 *                 items: { type: string }
 *     responses:
 *       200:
 *         description: Step 6 completed successfully
 */
router.put(
  '/organizations/:organizationId/step/6',
  authenticateTokenMiddleware,
  requireOnboardingOrgOwner,
  validateRequest(UpdateStep6Schema),
  onboardingController.updateStep6,
)

/**
 * @openapi
 * /api/v1/onboarding/organizations/{organizationId}/step/7:
 *   put:
 *     tags: [Onboarding]
 *     summary: Update Step 7 - KYC Documents
 *     parameters:
 *       - in: path
 *         name: organizationId
 *         required: true
 *         schema: { type: string, format: cuid }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [entityType, documents]
 *             properties:
 *               entityType: { type: string, enum: [PERSONA_FISICA, PERSONA_MORAL] }
 *               documents:
 *                 type: object
 *                 properties:
 *                   ineUrl: { type: string }
 *                   rfcDocumentUrl: { type: string }
 *                   comprobanteDomicilioUrl: { type: string }
 *                   caratulaBancariaUrl: { type: string }
 *                   actaDocumentUrl: { type: string }
 *                   poderLegalUrl: { type: string }
 *     responses:
 *       200:
 *         description: Step 7 completed successfully
 */
router.put(
  '/organizations/:organizationId/step/7',
  authenticateTokenMiddleware,
  requireOnboardingOrgOwner,
  validateRequest(UpdateStep7Schema),
  onboardingController.updateStep7,
)

/**
 * @openapi
 * /api/v1/onboarding/organizations/{organizationId}/kyc/document/{documentKey}:
 *   put:
 *     tags: [Onboarding]
 *     summary: Upload a KYC document during onboarding
 *     description: Upload a single KYC document (INE, RFC, etc.) during onboarding. The document is stored in Firebase Storage and the URL is saved to OnboardingProgress.
 *     parameters:
 *       - in: path
 *         name: organizationId
 *         required: true
 *         schema: { type: string, format: cuid }
 *       - in: path
 *         name: documentKey
 *         required: true
 *         schema:
 *           type: string
 *           enum: [ine, rfcDocument, comprobanteDomicilio, caratulaBancaria, actaDocument, poderLegal]
 *     requestBody:
 *       required: true
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             properties:
 *               file:
 *                 type: string
 *                 format: binary
 *     responses:
 *       200:
 *         description: Document uploaded successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean }
 *                 message: { type: string }
 *                 data:
 *                   type: object
 *                   properties:
 *                     documentKey: { type: string }
 *                     url: { type: string }
 *       400:
 *         description: Invalid document key or no file provided
 */
router.put(
  '/organizations/:organizationId/kyc/document/:documentKey',
  authenticateTokenMiddleware,
  requireOnboardingOrgOwner,
  preserveContext(documentUpload.single('file')),
  onboardingController.uploadKycDocument,
)

/**
 * @openapi
 * /api/v1/onboarding/organizations/{organizationId}/step/8:
 *   put:
 *     tags: [Onboarding]
 *     summary: Update Step 8 - CLABE Payment Info
 *     parameters:
 *       - in: path
 *         name: organizationId
 *         required: true
 *         schema: { type: string, format: cuid }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [clabe, accountHolder]
 *             properties:
 *               clabe: { type: string, pattern: '^\\d{18}$' }
 *               bankName: { type: string }
 *               accountHolder: { type: string }
 *     responses:
 *       200:
 *         description: Step 8 completed successfully
 *       400:
 *         description: Invalid CLABE
 */
router.put(
  '/organizations/:organizationId/step/8',
  authenticateTokenMiddleware,
  requireOnboardingOrgOwner,
  validateRequest(UpdateStep8Schema),
  onboardingController.updateStep8,
)

/**
 * @openapi
 * /api/v1/onboarding/organizations/{organizationId}/complete:
 *   post:
 *     tags: [Onboarding]
 *     summary: Complete onboarding and create venue
 *     description: Finalizes onboarding process and creates the venue with all collected data
 *     parameters:
 *       - in: path
 *         name: organizationId
 *         required: true
 *         schema: { type: string, format: cuid }
 *     responses:
 *       201:
 *         description: Onboarding completed successfully, venue created
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message: { type: string }
 *                 venue:
 *                   type: object
 *                   properties:
 *                     id: { type: string }
 *                     slug: { type: string }
 *                     name: { type: string }
 *                     status: { type: string, enum: [TRIAL, ONBOARDING, PENDING_ACTIVATION, ACTIVE, SUSPENDED, ADMIN_SUSPENDED, CLOSED] }
 *                 summary:
 *                   type: object
 *                   properties:
 *                     categoriesCreated: { type: number }
 *                     productsCreated: { type: number }
 *                     demoDataSeeded: { type: boolean }
 *       400:
 *         description: Missing required steps
 *       404:
 *         description: Onboarding progress not found
 */
router.post(
  '/organizations/:organizationId/complete',
  authenticateTokenMiddleware,
  requireOnboardingOrgOwner,
  validateRequest(CompleteOnboardingSchema),
  onboardingController.completeOnboarding,
)

/**
 * GET /api/v1/onboarding/status
 * Get current user's onboarding status (org ID + progress + v2 setup data)
 * Used by the V2 SetupWizard to restore state on mount.
 */
router.get('/status', authenticateTokenMiddleware, onboardingController.getOnboardingStatus)

// =============================================
// V2 Setup Wizard Routes (Square-style)
// =============================================

/**
 * PUT /api/v1/onboarding/organizations/:organizationId/v2/step/:stepNumber
 * Save V2 step data (generic handler, validation per step is light)
 */
router.put(
  '/organizations/:organizationId/v2/step/:stepNumber',
  authenticateTokenMiddleware,
  requireOnboardingOrgOwner,
  validateRequest(V2StepParamsSchema),
  onboardingController.saveV2Step,
)

/**
 * POST /api/v1/onboarding/organizations/:organizationId/v2/accept-terms
 * Record terms and privacy acceptance
 */
router.post(
  '/organizations/:organizationId/v2/accept-terms',
  authenticateTokenMiddleware,
  requireOnboardingOrgOwner,
  validateRequest(V2AcceptTermsSchema),
  onboardingController.acceptV2Terms,
)

/**
 * POST /api/v1/onboarding/organizations/:organizationId/v2/complete
 * Complete V2 onboarding and create venue
 */
router.post(
  '/organizations/:organizationId/v2/complete',
  authenticateTokenMiddleware,
  requireOnboardingOrgOwner,
  validateRequest(V2CompleteSchema),
  onboardingController.completeV2Onboarding,
)

/**
 * POST /api/v1/onboarding/venues/:venueId/test-payment-link
 *
 * Wizard-only test charge: generates a real payment link via the venue's
 * connected Mercado Pago or Stripe Connect merchant. Gated by env flag at
 * registration time — if the flag is off, the endpoint simply doesn't exist (404).
 */
if (process.env.ENABLE_ONBOARDING_PAYMENT_PROVIDERS === 'true') {
  // Sólo el dueño de ESE negocio (antes bastaba cualquier sesión: creaba ligas de cobro reales en negocios ajenos).
  router.post(
    '/venues/:venueId/test-payment-link',
    authenticateTokenMiddleware,
    requireOnboardingVenueOwner,
    onboardingController.testPaymentLink,
  )
}

/**
 * POST /api/v1/onboarding/venues/:venueId/plan-setup-intent
 *
 * Returns a customer-scoped Stripe SetupIntent client_secret so the wizard's
 * plan step can collect the card via Stripe Elements. Gated by env flag at
 * registration time — if the flag is off, the endpoint simply doesn't exist (404).
 */
if (onboardingController.requiresBaseSubscriptionPlan()) {
  router.post(
    '/venues/:venueId/plan-setup-intent',
    authenticateTokenMiddleware,
    requireOnboardingVenueOwner,
    onboardingController.planSetupIntent,
  )
}

/**
 * @openapi
 * /api/v1/onboarding/organizations/{organizationId}/v2/launch-campaign:
 *   put:
 *     tags: [Onboarding, LaunchCampaigns]
 *     summary: Asocia una oferta de lanzamiento a un alta en curso (atribución)
 *     description: >
 *       Para quien ya tenía cuenta y llega por un anuncio (`/setup?oferta=…`), y como respaldo
 *       del `sessionStorage` del dashboard. NO aparta un lugar del cupo ni cobra nada.
 *     responses:
 *       200: { description: "{ launchOffer }" }
 *       403: { description: ORG_OWNER_REQUIRED }
 *       404: { description: LAUNCH_OFFER_NOT_FOUND }
 *       409: { description: LAUNCH_OFFER_UNAVAILABLE · ONBOARDING_ALREADY_COMPLETED · PLAN_ALREADY_ACTIVATED }
 */
router.put(
  '/organizations/:organizationId/v2/launch-campaign',
  authenticateTokenMiddleware,
  requireOnboardingOrgOwner,
  validateRequest(onboardingController.AttachLaunchCampaignSchema),
  onboardingController.attachLaunchCampaign,
)

/**
 * POST /api/v1/onboarding/organizations/:organizationId/v2/activate-plan
 *
 * Cobra el plan ANTES de terminar el alta (spec 2026-09-17 § 3.6).
 *
 * 🔴 Igual que `plan-setup-intent`, la ruta sólo EXISTE si el candado del plan está encendido:
 * con él apagado no hay nada que cobrar y el endpoint responde 404, que es más honesto que
 * aceptar la petición y no hacer nada.
 *
 * @openapi
 * /api/v1/onboarding/organizations/{organizationId}/v2/activate-plan:
 *   post:
 *     tags: [Onboarding, LaunchCampaigns]
 *     summary: Cobra el primer ciclo del plan (oferta de campaña o plan estándar)
 *     responses:
 *       200: { description: "{ status, alreadyActive, firstChargeCents, nextChargeAt, launchOffer? }" }
 *       402: { description: PLAN_PAYMENT_DECLINED }
 *       403: { description: ORG_OWNER_REQUIRED }
 *       409: { description: "OFFER_CHANGED · LAUNCH_OFFER_UNAVAILABLE · PLAN_ALREADY_ACTIVATED · PLAN_ACTIVE_WITHOUT_OFFER · PLAN_ACTIVATION_IN_PROGRESS · PLAN_PRICE_MISMATCH · PLAN_PAYMENT_REQUIRES_ACTION (details.clientSecret: secreto del primer pago para confirmarlo con 3D Secure en el navegador)" }
 *       503: { description: PLAN_ACTIVATION_PENDING }
 */
if (onboardingController.requiresBaseSubscriptionPlan()) {
  router.post(
    '/organizations/:organizationId/v2/activate-plan',
    authenticateTokenMiddleware,
    requireOnboardingOrgOwner,
    // Planes editables (B2, Task 6): el esquema de hoy primero; `STANDARD_SIN_TARJETA` sólo existe con una versión del editor.
    onboardingController.validarActivatePlan,
    onboardingController.activatePlanController,
  )
}

/**
 * GET /api/v1/onboarding/organizations/:organizationId/v2/tarjeta-de-la-prueba
 *
 * La tarjeta que Stripe cobraría al terminar la prueba sin tarjeta (planes editables B2, Task 6, §18): la ventana del alta la pide
 * al abrirse. Sólo informa; nada la compara al cobrar. Como `activate-plan`, sólo existe con el candado del plan encendido y sólo
 * para la dueña.
 *
 * @openapi
 * /api/v1/onboarding/organizations/{organizationId}/v2/tarjeta-de-la-prueba:
 *   get:
 *     tags: [Onboarding]
 *     summary: La tarjeta que Stripe cobraría al terminar la prueba sin tarjeta
 *     responses:
 *       200: { description: "{ tarjeta: { id, brand, last4 } | null }" }
 *       403: { description: ORG_OWNER_REQUIRED }
 *       409: { description: "OFFER_CHANGED (sin versión del editor: no hay prueba sin tarjeta)" }
 */
if (onboardingController.requiresBaseSubscriptionPlan()) {
  router.get(
    '/organizations/:organizationId/v2/tarjeta-de-la-prueba',
    authenticateTokenMiddleware,
    requireOnboardingOrgOwner,
    validateRequest(onboardingController.TarjetaDeLaPruebaSchema),
    onboardingController.tarjetaDeLaPruebaController,
  )
}

/**
 * POST /api/v1/onboarding/organizations/:organizationId/v2/retomar-pago
 *
 * «Confirmar mi pago» (planes editables B2, Task 5): retoma el reto del banco del intento del alta que quedó a medio pago,
 * aunque la oferta vigente ya no tenga opciones. Sólo lee la suscripción del intento; nunca cobra, anula ni crea nada en
 * Stripe. Como `activate-plan`, sólo existe con el candado del plan encendido y sólo para la dueña.
 *
 * @openapi
 * /api/v1/onboarding/organizations/{organizationId}/v2/retomar-pago:
 *   post:
 *     tags: [Onboarding]
 *     summary: Retoma el reto del banco del primer cobro del plan (sin cuerpo)
 *     responses:
 *       200: { description: "{ estado: 'RETO', clientSecret } · { estado: 'CERRADA' } · { estado: 'NADA' }" }
 *       403: { description: ORG_OWNER_REQUIRED }
 *       503: { description: PLAN_ACTIVATION_PENDING }
 */
if (onboardingController.requiresBaseSubscriptionPlan()) {
  router.post(
    '/organizations/:organizationId/v2/retomar-pago',
    authenticateTokenMiddleware,
    requireOnboardingOrgOwner,
    validateRequest(onboardingController.RetomarPagoSchema),
    onboardingController.retomarPagoController,
  )
}

/**
 * POST /api/v1/onboarding/organizations/:organizationId/v2/start-local-trial
 *
 * Planes libres B5 (E1): termina el alta con la prueba gratis sin tarjeta de un plan de la oferta v2, en la misma transacción. La
 * ruta existe siempre: la decide el interruptor `PLANES_LIBRES_LISTOS` dentro del servicio (apagado → 409 PLANES_LIBRES_APAGADO).
 *
 * @openapi
 * /api/v1/onboarding/organizations/{organizationId}/v2/start-local-trial:
 *   post:
 *     tags: [Onboarding]
 *     summary: Termina el alta con la prueba gratis sin tarjeta de un plan (planes libres)
 *     responses:
 *       200: { description: "{ yaExistia, prueba: { id, planId, startsAt, endsAt } }" }
 *       403: { description: ORG_OWNER_REQUIRED }
 *       409: { description: "PLANES_LIBRES_APAGADO · PLAN_FUERA_DE_VENTA · PLAN_SIN_PRUEBA_LOCAL · ONBOARDING_ALREADY_COMPLETED · TERMS_NOT_ACCEPTED · PLAN_ACTIVATION_IN_PROGRESS · HYBRID_ACTIVATION_PENDING" }
 */
router.post(
  '/organizations/:organizationId/v2/start-local-trial',
  authenticateTokenMiddleware,
  requireOnboardingOrgOwner,
  validateRequest(onboardingController.StartLocalTrialSchema),
  onboardingController.startLocalTrialController,
)

export default router
