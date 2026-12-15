/**
 * Superadmin Onboarding Controller
 *
 * Orchestrates the full venue creation wizard. Accepts all wizard data
 * in a single request and executes each step sequentially.
 *
 * Org + Venue creation are wrapped in a $transaction.
 * Remaining steps (pricing, terminal, settlement, features, invitations)
 * run individually — partial failures don't roll back the venue.
 */

import { Request, Response, NextFunction } from 'express'
import { exigirConfirmacionDePosiciones } from '@/services/shared/candadoDePosiciones'
import { PAID_PLAN_TIER_CODES } from '@/services/access/basePlan.service'
import { canAddSeat, lockSeatCap } from '@/services/access/seatCap.service'
import { exigirQueSePuedaConceder } from '@/services/access/concederPlan'
import { planesPedidos } from '@/services/access/concederPlanDecision'
import { ConflictError } from '@/errors/AppError'
import { Prisma, AccountType, StaffRole, InvitationStatus } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { generateSlug, validateSlug } from '@/utils/slugify'
import { bulkCreateSettlementConfigurations } from '@/services/superadmin/settlementConfiguration.service'
import { getEffectivePaymentConfig } from '@/services/organization-payment-config.service'
import { moduleService } from '@/services/modules/module.service'
import emailService from '@/services/email.service'
import logger from '@/config/logger'
import { BadRequestError, IncompatibleDeviceError } from '@/errors/AppError'
import { isProviderCompatibleWithBrand } from '@/lib/providerDeviceCompatibility'
import { normalizeTerminalSerialNumber } from '@/utils/terminalSerial'
import { resolveInitialVenueState } from '@/utils/venueOnboarding'
import { isValidIANATimezone } from '@/utils/sanitizeTimezone'
import { logAction } from '@/services/dashboard/activity-log.service'
import { assertAngelPayLoginsInVenue } from '@/lib/providerDeviceCompatibility'
import { addDays } from 'date-fns'
import { esCorreoDemo } from '@/services/demo/candadoDemo'
import { parseLinkedWizard } from '@/services/document-requests/wizardInput'
import { cajaPorDefectoDelNegocio } from '@/services/shared/cajaPorDefecto'
import {
  Selection,
  parseSelection,
  wizardHash,
  lockWizardTx,
  findWizardReplayTx,
  lockOrganizationTx,
  linkRequestToVenueTx,
  storeWizardResult,
} from '@/services/document-requests/venueLinks.service'

// ─── Types ───────────────────────────────────────────────────────────

interface StepResult {
  step: string
  status: 'success' | 'skipped' | 'error'
  message?: string
  data?: Record<string, unknown>
}

interface WizardPayload {
  documentRequest?: Selection
  // Step 1: Organization & Venue
  organization: {
    mode: 'existing' | 'new'
    id?: string // when mode === 'existing'
    name?: string
    email?: string
    phone?: string
  }
  venue: {
    name: string
    slug?: string // auto-generated if omitted
    venueType: string
    timezone?: string
    currency?: string
    address?: string
    city?: string
    state?: string
    zipCode?: string
    latitude?: number
    longitude?: number
    phone?: string
    email?: string
    website?: string
    entityType?: 'PERSONA_FISICA' | 'PERSONA_MORAL'
    rfc?: string
    legalName?: string
    zoneId?: string
  }

  // Step 2: Payment Configuration
  pricing?: {
    debitRate: number
    creditRate: number
    amexRate: number
    internationalRate: number
    fixedFeePerTransaction?: number
    monthlyServiceFee?: number
    useOrgConfig?: boolean
    // Merchant account to link to venue (when not using org config)
    merchantAccountId?: string
    // Create org-level config if it doesn't exist yet
    createOrgConfig?: {
      primaryAccountId: string
      secondaryAccountId?: string
      tertiaryAccountId?: string
      preferredProcessor?: string
    }
  }

  // Step 3: Terminal & Merchant (optional)
  terminal?: {
    serialNumber: string
    brand: string
    model: string
    name?: string
    environment: 'SANDBOX' | 'PRODUCTION'
  }

  // Step 4: Settlement
  settlement?: {
    debitDays?: number
    creditDays?: number
    amexDays?: number
    internationalDays?: number
    otherDays?: number
    dayType?: 'BUSINESS_DAYS' | 'CALENDAR_DAYS'
    cutoffTime?: string
    cutoffTimezone?: string
  }

  // Step 5: Team & Features
  team?: {
    owner: { email: string; firstName: string; lastName: string; role?: string }
    additionalStaff?: Array<{ email: string; firstName: string; lastName: string; role: string }>
  }
  features?: string[] // Feature codes
  modules?: Array<{ code: string; config?: Record<string, unknown>; preset?: string }>

  // Admin override: create the venue directly in ACTIVE (skips the KYC review queue).
  // Handled in-band here — NOT via a 2nd call to /venues/:id/approve, which requires
  // PENDING_ACTIVATION and therefore always failed for a wizard-created ONBOARDING venue.
  activateImmediately?: boolean
}

// ─── Helpers ─────────────────────────────────────────────────────────

async function generateUniqueSlug(base: string): Promise<string> {
  const slug = base
  let suffix = 0
  while (true) {
    const candidate = suffix === 0 ? slug : `${slug}-${suffix}`
    const existing = await prisma.venue.findUnique({ where: { slug: candidate }, select: { id: true } })
    if (!existing) return candidate
    suffix++
  }
}

// ─── Main Handler ────────────────────────────────────────────────────

/**
 * POST /api/v1/superadmin/onboarding/venue
 *
 * Creates a fully-configured venue from the wizard payload.
 */
export async function createVenueWizard(req: Request, res: Response, next: NextFunction) {
  try {
    const payload = (req.body?.documentRequest === undefined ? req.body : parseLinkedWizard(req.body)) as WizardPayload
    const { userId } = (req as any).authContext
    const steps: StepResult[] = []

    // ─── Validate required fields ──────────────────────────────
    if (!payload.organization) throw new BadRequestError('organization is required')
    if (!payload.venue?.name) throw new BadRequestError('venue.name is required')
    if (!payload.venue?.venueType) throw new BadRequestError('venue.venueType is required')
    // Una zona que no es IANA («GMT-7») hace que el SERVIDOR y el POS corten el día distinto (hz:e9a05344:D2).
    if (payload.venue.timezone && !isValidIANATimezone(payload.venue.timezone)) throw new BadRequestError('Zona horaria inválida')

    if (payload.organization.mode === 'existing' && !payload.organization.id) {
      throw new BadRequestError('organization.id is required when mode is "existing"')
    }
    if (payload.organization.mode === 'new') {
      if (!payload.organization.name) throw new BadRequestError('organization.name is required for new org')
      if (!payload.organization.email) throw new BadRequestError('organization.email is required for new org')
      if (!payload.organization.phone) throw new BadRequestError('organization.phone is required for new org')
    }

    // Un negocio nuevo todavía no tiene llaves de AngelPay: un comercio con llave es de otro negocio y la terminal no
    // podría cobrar (IQ, 20-oct-2026). `''` no es el negocio de ninguna llave.
    if (payload.pricing?.merchantAccountId) await assertAngelPayLoginsInVenue('', [payload.pricing.merchantAccountId])

    const selection = payload.documentRequest === undefined ? undefined : parseSelection(payload.documentRequest)
    const onboardingHash = selection ? wizardHash({ ...payload, documentRequest: selection }) : undefined

    // ─── Step 1: Organization + Venue (transactional) ──────────
    let organizationId: string
    let venueId: string
    let venueSlug: string

    try {
      const result = await prisma.$transaction(async tx => {
        // Deduplicate before looking at the current request: it may have been renewed/revoked since this creation.
        if (onboardingHash) {
          await lockWizardTx(tx, onboardingHash)
          const replay = await findWizardReplayTx(tx, onboardingHash)
          if (replay) return { replay }
        }
        // Organization
        let orgId: string
        if (payload.organization.mode === 'new') {
          const orgSlug = generateSlug(payload.organization.name!)
          const org = await tx.organization.create({
            data: {
              name: payload.organization.name!,
              slug: orgSlug,
              email: payload.organization.email!,
              phone: payload.organization.phone!,
              // El alta la hizo el SUPERADMIN: sin esto el panel manda a la dueña al asistente de alta propia, que
              // puede crearle OTRA sucursal, y Google le abre la sesión de alta (hz:77148fd2:D1, Codex r2 #1 y #4).
              // Igual que los negocios demo y el del equipo de ventas.
              onboardingCompletedAt: new Date(),
            },
          })
          orgId = org.id
        } else {
          orgId = payload.organization.id!
          if (selection) await lockOrganizationTx(tx, orgId)
          // Verify org exists
          const existing = await tx.organization.findUnique({ where: { id: orgId }, select: { id: true } })
          if (!existing) throw new BadRequestError(`Organization ${orgId} not found`)
        }

        // Venue
        const baseSlug = payload.venue.slug || generateSlug(payload.venue.name)
        const slugValidation = validateSlug(baseSlug)
        if (!slugValidation.isValid) throw new BadRequestError(`Invalid slug: ${slugValidation.error}`)

        // For unique slug we need to check outside tx, but slug collision is rare
        // If it collides, the unique constraint will catch it
        const slug = await generateUniqueSlug(baseSlug)

        // ONBOARDING by default; ACTIVE when the operator pre-approves KYC (activateImmediately).
        const initialState = resolveInitialVenueState(payload.activateImmediately, userId)

        const venue = await tx.venue.create({
          data: {
            organizationId: orgId,
            name: payload.venue.name,
            slug,
            type: payload.venue.venueType as any,
            timezone: payload.venue.timezone || 'America/Mexico_City',
            currency: payload.venue.currency || 'MXN',
            country: 'MX',
            address: payload.venue.address,
            city: payload.venue.city,
            state: payload.venue.state,
            zipCode: payload.venue.zipCode,
            latitude: payload.venue.latitude ? new Prisma.Decimal(payload.venue.latitude) : null,
            longitude: payload.venue.longitude ? new Prisma.Decimal(payload.venue.longitude) : null,
            phone: payload.venue.phone,
            email: payload.venue.email,
            website: payload.venue.website,
            entityType: payload.venue.entityType as any,
            rfc: payload.venue.rfc,
            legalName: payload.venue.legalName,
            zoneId: payload.venue.zoneId || null,
            status: initialState.status,
            statusChangedAt: new Date(),
            statusChangedBy: initialState.statusChangedBy,
            active: initialState.active,
            // Pre-aprobar KYC: mirror approveKyc's fields so the venue doesn't land ACTIVE
            // but still NOT_SUBMITTED (which forced a second manual KYC approval).
            kycStatus: initialState.kycStatus,
            kycCompletedAt: initialState.kycCompletedAt,
            kycVerifiedBy: initialState.kycVerifiedBy,
          },
        })

        // Create VenueSettings
        await tx.venueSettings.create({
          data: { venueId: venue.id },
        })

        if (selection) {
          await linkRequestToVenueTx(
            tx,
            selection.id,
            { venueId: venue.id, submissionVersion: selection.submissionVersion, confirmed: true },
            userId,
            onboardingHash,
          )
        }
        return { orgId, venueId: venue.id, venueSlug: slug, replay: undefined }
      })

      if (result.replay) {
        res.status(200).json(result.replay)
        return
      }
      organizationId = result.orgId!
      venueId = result.venueId!
      venueSlug = result.venueSlug!

      steps.push({
        step: 'organization',
        status: 'success',
        data: {
          organizationId,
          isNew: payload.organization.mode === 'new',
        },
      })
      steps.push({
        step: 'venue',
        status: 'success',
        data: { venueId, venueSlug },
      })

      // Audit trail — creating a venue is a value-mutating action, so it must land in ActivityLog
      // (logAction is best-effort and never throws). When the operator pre-approved KYC we also
      // record the approval, mirroring approveVenue's 'VENUE_APPROVED'.
      await logAction({
        staffId: userId,
        venueId,
        action: 'VENUE_CREATED',
        entity: 'Venue',
        entityId: venueId,
        data: {
          organizationId,
          venueSlug,
          isNewOrg: payload.organization.mode === 'new',
          activatedImmediately: payload.activateImmediately === true,
        },
      })
      if (payload.activateImmediately === true) {
        await logAction({
          staffId: userId,
          venueId,
          action: 'VENUE_APPROVED',
          entity: 'Venue',
          entityId: venueId,
          data: { via: 'onboarding_wizard' },
        })
        // The pre-approval also marks KYC as VERIFIED — mirror approveKyc's audit event so the
        // KYC trail is complete (who approved it and through which path).
        await logAction({
          staffId: userId,
          venueId,
          action: 'KYC_APPROVED',
          entity: 'Venue',
          entityId: venueId,
          data: { via: 'onboarding_wizard' },
        })
      }
    } catch (error: any) {
      logger.error('Onboarding wizard: org+venue creation failed', { error: error.message })
      throw error // Can't continue without org+venue
    }

    // ─── Step 2: Pricing ───────────────────────────────────────
    if (payload.pricing?.useOrgConfig) {
      // Use org-level config. Create OrganizationPaymentConfig + OrganizationPricingStructure if needed.
      try {
        const existingOrgConfig = await prisma.organizationPaymentConfig.findUnique({
          where: { organizationId },
        })

        if (!existingOrgConfig && payload.pricing.createOrgConfig?.primaryAccountId) {
          const createOrgConfig = payload.pricing.createOrgConfig
          const pricing = payload.pricing // el estrechamiento de `payload.pricing` no llega dentro de la transacción
          // Configuración + tarifa PRIMARY en UNA transacción con el candado de posiciones (tarifa al comercio, paso 1): la tarifa
          // PRIMARY del formulario cuenta como capturada; SECONDARY/TERTIARY sólo se rechazan si la organización ya tenía tarifa
          // en ellas (el paso queda en error, como cualquier error de este paso).
          await prisma.$transaction(async tx => {
            await exigirConfirmacionDePosiciones(tx, {
              objetivo: { organizationId },
              siguiente: {
                PRIMARY: createOrgConfig.primaryAccountId,
                SECONDARY: createOrgConfig.secondaryAccountId || null,
                TERTIARY: createOrgConfig.tertiaryAccountId || null,
              },
              tarifaCapturada: ['PRIMARY'],
              cuentaAnteriorYaVerificada: true,
            })
            // Create OrganizationPaymentConfig
            await tx.organizationPaymentConfig.create({
              data: {
                organizationId,
                primaryAccountId: createOrgConfig.primaryAccountId,
                secondaryAccountId: createOrgConfig.secondaryAccountId || null,
                tertiaryAccountId: createOrgConfig.tertiaryAccountId || null,
                preferredProcessor: (createOrgConfig.preferredProcessor as any) || 'AUTO',
              },
            })

            // Create OrganizationPricingStructure with the rates from the form
            await tx.organizationPricingStructure.create({
              data: {
                organizationId,
                accountType: AccountType.PRIMARY,
                debitRate: new Prisma.Decimal(pricing.debitRate),
                creditRate: new Prisma.Decimal(pricing.creditRate),
                amexRate: new Prisma.Decimal(pricing.amexRate),
                internationalRate: new Prisma.Decimal(pricing.internationalRate),
                fixedFeePerTransaction: pricing.fixedFeePerTransaction ? new Prisma.Decimal(pricing.fixedFeePerTransaction) : null,
                monthlyServiceFee: pricing.monthlyServiceFee ? new Prisma.Decimal(pricing.monthlyServiceFee) : null,
                effectiveFrom: new Date(),
                active: true,
              },
            })
          })

          steps.push({ step: 'pricing', status: 'success', message: 'Organization payment config + pricing created' })
        } else if (existingOrgConfig) {
          steps.push({ step: 'pricing', status: 'success', message: 'Using existing organization config' })
        } else {
          steps.push({
            step: 'pricing',
            status: 'skipped',
            message: 'useOrgConfig set but no primaryAccountId provided and org has no config',
          })
        }
      } catch (error: any) {
        logger.error('Onboarding wizard: org pricing creation failed', { error: error.message, organizationId })
        steps.push({ step: 'pricing', status: 'error', message: error.message })
      }
    } else if (payload.pricing) {
      // Create venue-level pricing + VenuePaymentConfig
      try {
        await prisma.venuePricingStructure.create({
          data: {
            venueId,
            accountType: AccountType.PRIMARY,
            debitRate: new Prisma.Decimal(payload.pricing.debitRate),
            creditRate: new Prisma.Decimal(payload.pricing.creditRate),
            amexRate: new Prisma.Decimal(payload.pricing.amexRate),
            internationalRate: new Prisma.Decimal(payload.pricing.internationalRate),
            includesTax: (payload.pricing as any).includesTax ?? null,
            ...((payload.pricing as any).taxRate !== undefined ? { taxRate: new Prisma.Decimal((payload.pricing as any).taxRate) } : {}),
            fixedFeePerTransaction: payload.pricing.fixedFeePerTransaction
              ? new Prisma.Decimal(payload.pricing.fixedFeePerTransaction)
              : null,
            monthlyServiceFee: payload.pricing.monthlyServiceFee ? new Prisma.Decimal(payload.pricing.monthlyServiceFee) : null,
            effectiveFrom: new Date(),
          },
        })

        // Create VenuePaymentConfig if a merchant account was selected
        if (payload.pricing.merchantAccountId) {
          await prisma.venuePaymentConfig.create({
            data: {
              venueId,
              primaryAccountId: payload.pricing.merchantAccountId,
            },
          })
        }

        steps.push({ step: 'pricing', status: 'success' })
      } catch (error: any) {
        logger.error('Onboarding wizard: venue pricing creation failed', { error: error.message, venueId })
        steps.push({ step: 'pricing', status: 'error', message: error.message })
      }
    } else {
      steps.push({ step: 'pricing', status: 'skipped' })
    }

    // ─── Step 3: Terminal (optional) ───────────────────────────
    // Creates a Terminal record for the venue. Blumon auto-fetch (which creates
    // MerchantAccount + credentials) should be called from the frontend BEFORE
    // submitting the wizard, or separately after. If auto-fetch was done, the
    // merchantAccountId is passed in pricing.merchantAccountId and linked above.
    if (payload.terminal?.serialNumber) {
      try {
        // Provider ↔ device-brand compatibility guard (Task 11 / validation
        // point #2). If a merchant account is being linked to a brand-known
        // terminal, verify compatibility before create (no terminal id yet, so
        // we use the synchronous predicate against the prospective brand).
        const prospectiveBrand = payload.terminal.brand || 'PAX'
        if (payload.pricing?.merchantAccountId) {
          const merchant = await prisma.merchantAccount.findUnique({
            where: { id: payload.pricing.merchantAccountId },
            select: { id: true, provider: { select: { code: true } } },
          })
          if (merchant && !isProviderCompatibleWithBrand(merchant.provider.code, prospectiveBrand)) {
            throw new IncompatibleDeviceError(
              `Cannot assign ${merchant.provider.code} merchant ${merchant.id} to ${prospectiveBrand} terminal`,
            )
          }
        }

        const terminal = await prisma.terminal.create({
          data: {
            venueId,
            serialNumber: normalizeTerminalSerialNumber(payload.terminal.serialNumber, 'TPV_ANDROID'),
            brand: prospectiveBrand,
            model: payload.terminal.model || '',
            name: payload.terminal.name || `Terminal ${payload.terminal.serialNumber}`,
            type: 'TPV_ANDROID',
            sinCaja: (await cajaPorDefectoDelNegocio(prisma, venueId, 'TPV_ANDROID')).sinCaja,
            status: 'ACTIVE',
            // If a merchant account was linked, attach it to the terminal
            ...(payload.pricing?.merchantAccountId ? { assignedMerchantIds: [payload.pricing.merchantAccountId] } : {}),
          },
        })
        steps.push({
          step: 'terminal',
          status: 'success',
          data: { terminalId: terminal.id },
        })
      } catch (error: any) {
        logger.error('Onboarding wizard: terminal creation failed', { error: error.message, venueId })
        steps.push({ step: 'terminal', status: 'error', message: error.message })
      }
    } else {
      steps.push({ step: 'terminal', status: 'skipped' })
    }

    // ─── Step 4: Settlement ────────────────────────────────────
    // Settlement configs require a merchantAccountId. Resolve via inheritance
    // (VenuePaymentConfig → OrganizationPaymentConfig). If no config found, skip.
    if (payload.settlement) {
      // Use effective payment config (supports org-level inheritance)
      const effectiveConfig = await getEffectivePaymentConfig(venueId)
      const merchantAccountId = effectiveConfig?.config?.primaryAccountId || null
      const merchantAccount = merchantAccountId ? { id: merchantAccountId } : null

      if (merchantAccount) {
        try {
          const cardTypes = ['DEBIT', 'CREDIT', 'AMEX', 'INTERNATIONAL', 'OTHER'] as const
          const dayMapping = {
            DEBIT: payload.settlement.debitDays ?? 1,
            CREDIT: payload.settlement.creditDays ?? 3,
            AMEX: payload.settlement.amexDays ?? 5,
            INTERNATIONAL: payload.settlement.internationalDays ?? 3,
            OTHER: payload.settlement.otherDays ?? 3,
          }

          await bulkCreateSettlementConfigurations(
            merchantAccount.id,
            cardTypes.map(cardType => ({
              cardType: cardType as any,
              settlementDays: dayMapping[cardType],
              settlementDayType: (payload.settlement!.dayType || 'BUSINESS_DAYS') as any,
              cutoffTime: payload.settlement!.cutoffTime || '23:00',
              cutoffTimezone: payload.settlement!.cutoffTimezone || 'America/Mexico_City',
            })),
            new Date(),
            userId,
          )
          steps.push({ step: 'settlement', status: 'success' })
        } catch (error: any) {
          logger.error('Onboarding wizard: settlement config failed', { error: error.message, venueId })
          steps.push({ step: 'settlement', status: 'error', message: error.message })
        }
      } else {
        steps.push({
          step: 'settlement',
          status: 'skipped',
          message: 'No merchant account found. Create terminal first, then configure settlement.',
        })
      }
    } else {
      steps.push({ step: 'settlement', status: 'skipped' })
    }

    // ─── Step 5a: Features ─────────────────────────────────────
    if (payload.features && payload.features.length > 0) {
      try {
        const features = await prisma.feature.findMany({
          where: { code: { in: payload.features }, active: true },
        })

        // 🔴 Codex R2 (ronda 2): el wizard creaba una fila por cada código pedido, sin mirar nada. Con `PLAN_PRO` y
        // `PLAN_PREMIUM` en el mismo payload dejaba los DOS planes activos de una sola pasada; y encima de un negocio
        // que ya tuviera plan, un segundo. Un negocio tiene UN plan.
        const codigosDePlan = planesPedidos(
          features.map(f => f.code),
          PAID_PLAN_TIER_CODES,
        )
        const planes = features.filter(f => codigosDePlan.includes(f.code))
        if (planes.length > 1) {
          throw new ConflictError('Un negocio tiene UN plan: elige PRO o PREMIUM, no los dos.', 'DOS_PLANES_EN_EL_ALTA')
        }
        // 🔴 Codex ronda 3 (hallazgo 13): comprobar y crear van en la MISMA transacción, con el candado sostenido
        // hasta el commit. Comprobar en una y escribir en otra deja que otra concesión se cuele en medio.
        const crearFilas = async (tx: Prisma.TransactionClient) => {
          for (const feature of features) {
            await tx.venueFeature.create({
              data: {
                venueId,
                featureId: feature.id,
                active: true,
                monthlyPrice: feature.monthlyPrice,
                startDate: new Date(),
              },
            })
          }
        }
        if (planes.length === 1) {
          await prisma.$transaction(async tx => {
            await tx.$executeRaw`SET LOCAL lock_timeout = '15s'`
            await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`stripe-obligaciones:${venueId}`}))::text`
            const filasDePlan = await tx.venueFeature.findMany({
              where: { venueId, feature: { code: { in: [...PAID_PLAN_TIER_CODES] } } },
              select: { featureId: true, active: true, stripeSubscriptionId: true },
              take: PAID_PLAN_TIER_CODES.length,
            })
            exigirQueSePuedaConceder(filasDePlan, planes[0].id)
            await crearFilas(tx)
          })
        } else {
          await crearFilas(prisma as unknown as Prisma.TransactionClient)
        }

        steps.push({
          step: 'features',
          status: 'success',
          data: { enabled: features.map(f => f.code) },
        })
      } catch (error: any) {
        logger.error('Onboarding wizard: features step failed', { error: error.message, venueId })
        steps.push({ step: 'features', status: 'error', message: error.message })
      }
    } else {
      steps.push({ step: 'features', status: 'skipped' })
    }

    // ─── Step 5b: Team Invitations ─────────────────────────────
    // Después del plan (5a): de él sale cuántas personas caben.
    if (payload.team?.owner) {
      try {
        // En minúsculas, como toda cuenta: con una mayúscula no se encontraba la que ya existe y se creaba otra (hz:77148fd2:D1).
        const allInvites = [{ ...payload.team.owner, role: payload.team.owner.role || 'OWNER' }, ...(payload.team.additionalStaff || [])]
          .map(i => ({ ...i, email: i.email.trim().toLowerCase() }))
          // Un correo repetido es una sola persona y un solo lugar; gana la primera vez (la dueña). Un renglón vacío no es nadie.
          .filter((i, n, todas) => i.email && todas.findIndex(o => o.email === i.email) === n)
        // hz:f26b3afc:D4: un usuario demo tiene contraseña pública, y este paso da la membresía ANTES de aceptar (Codex r1).
        const correoDemo = allInvites.find(i => esCorreoDemo(i.email))
        if (correoDemo) throw new BadRequestError(`${correoDemo.email} es un usuario de demostración: no se puede invitar a un negocio`)

        const org = await prisma.organization.findUnique({
          where: { id: organizationId },
          select: { name: true },
        })
        const venue = await prisma.venue.findUnique({
          where: { id: venueId },
          select: { name: true },
        })

        // Sólo se invita a quien cabe, la dueña primero (hz:fcd47470:D4): cada invitación pendiente ya ocupa un lugar, y con una de
        // más NINGUNA se podía aceptar («Llegaste al límite…»), tampoco la de la dueña, hasta que alguien cancelara.
        const lasQueCaben = ({ cap, current }: { cap: number | null; current: number }) =>
          cap === null ? allInvites : allInvites.slice(0, Math.max(0, cap - current))

        // En este orden: la cuenta, la invitación y el correo. La cuenta va ANTES y fuera del candado (Codex r2 y r3): dentro, dos altas
        // con las mismas personas en otro orden se trababan; después, la invitación ya se podía aceptar sin su cuenta, y si fallaba
        // una cuenta quedaban invitaciones sin correo ocupando lugares. Este conteo es previo; el que vale es el de abajo, con el candado.
        for (const invite of lasQueCaben(await canAddSeat(venueId))) {
          // 🔴 A una cuenta que YA existe no se le da la membresía al invitarla: nace al ACEPTAR (`acceptInvitation`).
          // Antes quedaba dueña de la organización desde su sesión de siempre, sin haber aceptado (Codex r7 #1,
          // hz:f65dda20:D4). La cuenta nueva nace PROVISIONAL y SIN membresía (hz:77148fd2:D1): no puede entrar, y una
          // invitación cancelada o vencida no deja nada que cuente como dueña ni que Soporte pueda revivir. La membresía
          // nace al aceptar (`acceptInvitation` la crea con el rol de la invitación, como primaria).
          // Sólo en minúsculas exactas, como el login del panel, del POS y de la TPV: una cuenta vieja guardada con
          // mayúsculas no entra a ningún lado, así que reutilizarla dejaba a la dueña sin poder entrar; y buscar «sin
          // distinguir mayúsculas» con Prisma es ILIKE, donde «_» y «%» son comodines (hz:77148fd2:D1, revisión de publicar).
          const existe = await prisma.staff.findUnique({ where: { email: invite.email }, select: { id: true } })
          if (!existe) {
            await prisma.staff
              .create({
                data: {
                  email: invite.email,
                  firstName: invite.firstName,
                  lastName: invite.lastName,
                  active: false,
                  emailVerified: false,
                },
              })
              .catch(e => {
                if (e?.code !== 'P2002') throw e // otra alta la creó en este instante: es la misma persona
              })
          }
        }

        // Se cuentan y se guardan juntas bajo el candado del tope, como «Equipo».
        const { invitadas, sinLugar, cap } = await prisma.$transaction(async tx => {
          await lockSeatCap(tx, [venueId])
          const cupo = await canAddSeat(venueId, { db: tx })
          const caben = lasQueCaben(cupo)
          const invitadas: { invite: (typeof allInvites)[number]; token: string }[] = []

          for (const invite of caben) {
            const expiresAt = addDays(new Date(), 7)

            // El código lo pone la base (cuid), como en el panel: el formulario sólo acepta ése (hz:77148fd2:D1).
            const invitation = await tx.invitation.create({
              data: {
                email: invite.email,
                type: invite.role === 'OWNER' || invite.role === 'ADMIN' ? 'VENUE_ADMIN' : 'VENUE_STAFF',
                status: InvitationStatus.PENDING,
                role: invite.role as StaffRole,
                venueId,
                organizationId,
                invitedById: userId,
                expiresAt,
              },
            })
            invitadas.push({ invite, token: invitation.token })
          }
          return { invitadas, sinLugar: allInvites.slice(caben.length).map(i => i.email), cap: cupo.cap }
        })

        for (const { invite, token } of invitadas) {
          // Send email
          const inviteLink = `${process.env.FRONTEND_URL || 'http://localhost:3000'}/invite/${token}`
          try {
            await emailService.sendTeamInvitation(invite.email, {
              inviterName: 'Superadmin',
              venueName: venue?.name || payload.venue.name,
              organizationName: org?.name || 'Avoqado',
              role: invite.role,
              inviteLink,
            })
          } catch (emailErr: any) {
            logger.warn('Onboarding wizard: invitation email failed', { email: invite.email, error: emailErr.message })
          }
        }

        steps.push({
          step: 'invitations',
          // `error` para que el resumen lo marque y mande a Equipo; el mensaje empieza por a quién le faltó.
          status: sinLugar.length ? 'error' : 'success',
          ...(sinLugar.length
            ? { message: `Sin invitar: ${sinLugar.join(', ')}. El plan sólo permite ${cap} usuarios; los demás sí quedaron invitados.` }
            : {}),
          data: { count: invitadas.length, ...(sinLugar.length ? { notInvited: sinLugar } : {}) },
        })
      } catch (error: any) {
        logger.error('Onboarding wizard: invitation step failed', { error: error.message, venueId })
        steps.push({ step: 'invitations', status: 'error', message: error.message })
      }
    } else {
      steps.push({ step: 'invitations', status: 'skipped' })
    }

    // ─── Step 5c: Modules ──────────────────────────────────────
    if (payload.modules && payload.modules.length > 0) {
      try {
        for (const mod of payload.modules) {
          await moduleService.enableModule(venueId, mod.code as any, userId, mod.config, mod.preset)
        }
        steps.push({
          step: 'modules',
          status: 'success',
          data: { enabled: payload.modules.map(m => m.code) },
        })
      } catch (error: any) {
        logger.error('Onboarding wizard: modules step failed', { error: error.message, venueId })
        steps.push({ step: 'modules', status: 'error', message: error.message })
      }
    } else {
      steps.push({ step: 'modules', status: 'skipped' })
    }

    // ─── Response ──────────────────────────────────────────────
    logger.info('Onboarding wizard completed', {
      venueId,
      venueSlug,
      organizationId,
      steps: steps.map(s => `${s.step}:${s.status}`).join(', '),
    })

    const response = { success: true, venueId, venueSlug, organizationId, steps }
    if (onboardingHash) await storeWizardResult(onboardingHash, response as unknown as Prisma.InputJsonValue)
    res.status(201).json(response)
  } catch (error) {
    next(error)
  }
}

// ─── Helper Endpoints ────────────────────────────────────────

/**
 * GET /api/v1/superadmin/onboarding/org-payment-status/:orgId
 *
 * Returns whether the org has an OrganizationPaymentConfig and its pricing.
 */
export async function getOrgPaymentStatus(req: Request, res: Response, next: NextFunction) {
  try {
    const { orgId } = req.params

    const config = await prisma.organizationPaymentConfig.findUnique({
      where: { organizationId: orgId },
      include: {
        primaryAccount: { include: { provider: true } },
        secondaryAccount: { include: { provider: true } },
        tertiaryAccount: { include: { provider: true } },
      },
    })

    const pricing = await prisma.organizationPricingStructure.findMany({
      where: { organizationId: orgId, active: true },
      orderBy: { effectiveFrom: 'desc' },
    })

    res.json({
      hasConfig: !!config,
      config,
      pricing,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * GET /api/v1/superadmin/onboarding/merchant-accounts
 *
 * Returns active merchant accounts for the org config selector dropdown.
 */
/**
 * GET /api/v1/superadmin/onboarding/organizations
 *
 * Returns organizations with venue count and payment config status for the wizard selector.
 */
export async function getOrganizationsForSelector(req: Request, res: Response, next: NextFunction) {
  try {
    const organizations = await prisma.organization.findMany({
      select: {
        id: true,
        name: true,
        slug: true,
        email: true,
        _count: { select: { venues: true } },
      },
      orderBy: { name: 'asc' },
    })

    // Check payment config existence in bulk
    const orgIds = organizations.map(o => o.id)
    const paymentConfigs = await prisma.organizationPaymentConfig.findMany({
      where: { organizationId: { in: orgIds } },
      select: { organizationId: true },
    })
    const configSet = new Set(paymentConfigs.map(c => c.organizationId))

    const data = organizations.map(org => ({
      ...org,
      hasPaymentConfig: configSet.has(org.id),
    }))

    res.json({ data })
  } catch (error) {
    next(error)
  }
}

export async function getMerchantAccountsForSelector(req: Request, res: Response, next: NextFunction) {
  try {
    const accounts = await prisma.merchantAccount.findMany({
      where: { active: true },
      select: {
        id: true,
        displayName: true,
        alias: true,
        externalMerchantId: true,
        provider: { select: { name: true, code: true } },
      },
      orderBy: { createdAt: 'desc' },
    })

    res.json({ data: accounts })
  } catch (error) {
    next(error)
  }
}
