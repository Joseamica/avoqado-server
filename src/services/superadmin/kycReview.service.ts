/**
 * KYC Review Service (Superadmin)
 *
 * Handles KYC document review and processor assignment workflow.
 * Superadmin reviews venue documents, assigns payment processor, sets rates,
 * and creates MerchantAccount upon approval.
 */

import {
  Prisma,
  NotificationType,
  NotificationPriority,
  NotificationChannel,
  VenueStatus,
  type Venue,
  type VenueType,
} from '@prisma/client'
import { exigirConfirmacionDePosiciones, tomarCandado, type ConfirmacionDePosiciones } from '@/services/shared/candadoDePosiciones'
import prisma from '@/utils/prismaClient'
import { CON_DOCUMENTOS_KYC } from '@/utils/documentosKyc'
import logger from '@/config/logger'
import { BadRequestError, ConflictError, NotFoundError } from '@/errors/AppError'
import { NON_OPERATIONAL_VENUE_STATUSES } from '@/lib/venueStatus.constants'
import * as notificationService from '@/services/dashboard/notification.service'
import { sendKycDocumentsToBlumon, sendKycSubmissionNotification } from '@/services/resend.service'
import { generateBlumonExcel } from '@/services/superadmin/blumonExcelGenerator.service'
import { logAction } from '../dashboard/activity-log.service'
import { porQueNoSale } from '../dashboard/terminalOrder/puedeSalir'
import { avisarPedidosPorEnviar } from '../dashboard/terminalOrder/terminalOrder.service'
import { filterDeliverableRecipients } from '@/utils/undeliverableEmail'
import { VIDEO, videoParaEmpezar } from '@/utils/videosDeAyuda'
import { duenoDeLosAvisos, ligaDeDocumentos } from '@/services/onboarding/ligaDeDocumentos'

/**
 * Get all venues pending KYC review
 *
 * @returns List of venues with PENDING_REVIEW or IN_REVIEW status
 */
export async function getPendingKycVenues() {
  const venues = await prisma.venue.findMany({
    omit: CON_DOCUMENTOS_KYC, // las ligas del KYC (hz:9ec1f8a5:D2)
    where: {
      kycStatus: {
        in: ['PENDING_REVIEW', 'IN_REVIEW'],
      },
    },
    include: {
      organization: {
        select: {
          id: true,
          name: true,
        },
      },
    },
    orderBy: {
      createdAt: 'asc', // Oldest first (FIFO)
    },
  })

  return venues
}

/**
 * Get KYC details for a specific venue
 *
 * @param venueId - Venue ID to get KYC details for
 * @returns Venue with KYC documents and payment info from onboarding
 */
export async function getVenueKycDetails(venueId: string) {
  const venue = await prisma.venue.findUnique({
    where: { id: venueId },
    omit: CON_DOCUMENTOS_KYC, // las ligas del KYC (hz:9ec1f8a5:D2)
    include: {
      organization: {
        select: {
          id: true,
          name: true,
        },
      },
    },
  })

  if (!venue) {
    throw new NotFoundError(`Venue ${venueId} not found`)
  }

  // Get venue owner (Staff user with OWNER role)
  const ownerAssignment = await prisma.staffVenue.findFirst({
    where: {
      venueId,
      role: 'OWNER',
      active: true,
    },
    include: {
      staff: {
        select: {
          firstName: true,
          lastName: true,
          email: true,
          phone: true,
        },
      },
    },
  })

  // Get onboarding progress to retrieve CLABE from step8_paymentInfo
  const onboarding = await prisma.onboardingProgress.findUnique({
    where: { organizationId: venue.organizationId },
  })

  // Extract payment info from onboarding (temporary storage)
  // Mismo respaldo que abajo: `v2SetupData.step7` es donde el asistente V2 dejó la CLABE.
  const paymentInfo = (onboarding?.step8_paymentInfo as any) ?? (onboarding?.v2SetupData as any)?.step7 ?? null

  return {
    venue,
    owner: {
      firstName: ownerAssignment?.staff.firstName || '',
      lastName: ownerAssignment?.staff.lastName || '',
      email: ownerAssignment?.staff.email || '',
      phone: ownerAssignment?.staff.phone || null,
    },
    bankInfo: {
      clabe: paymentInfo?.clabe,
      bankName: paymentInfo?.bankName,
      accountHolder: paymentInfo?.accountHolder,
    },
    documents: {
      ineUrl: venue.idDocumentUrl, // INE/IFE
      rfcDocumentUrl: venue.rfcDocumentUrl,
      comprobanteDomicilioUrl: venue.comprobanteDomicilioUrl,
      caratulaBancariaUrl: venue.caratulaBancariaUrl,
      actaConstitutivaUrl: venue.actaDocumentUrl, // Acta Constitutiva
      poderLegalUrl: venue.poderLegalUrl,
    },
  }
}

/**
 * Send KYC documents to Blumon after approval
 *
 * This is a fire-and-forget operation - failure does not block the approval.
 * Collects all venue, owner, and document info and sends to configured Blumon emails.
 * Also generates Blumon Excel from KYC documents using Claude Vision.
 *
 * @param venueId - Venue ID that was approved
 * @param approvedById - Staff ID who approved the KYC
 */
async function sendKycToBlumonAfterApproval(venueId: string, approvedById: string): Promise<void> {
  try {
    // Get complete venue data with all relationships
    const venue = await prisma.venue.findUnique({
      where: { id: venueId },
      omit: CON_DOCUMENTOS_KYC, // las ligas del KYC (hz:9ec1f8a5:D2)
      include: {
        organization: {
          select: {
            id: true,
            name: true,
          },
        },
      },
    })

    if (!venue) {
      logger.warn(`Cannot send KYC to Blumon: Venue ${venueId} not found`)
      return
    }

    // Get venue owner (Staff user with OWNER role)
    const ownerAssignment = await prisma.staffVenue.findFirst({
      where: {
        venueId,
        role: 'OWNER',
        active: true,
      },
      include: {
        staff: {
          select: {
            firstName: true,
            lastName: true,
            email: true,
            phone: true,
          },
        },
      },
    })

    // Get onboarding progress to retrieve CLABE from step8_paymentInfo
    const onboarding = await prisma.onboardingProgress.findUnique({
      where: { organizationId: venue.organizationId },
    })

    // Extract payment info from onboarding (temporary storage)
    // 🔴 Respaldo a `v2SetupData.step7` (spec 2026-09-17 § 4.2): el asistente V2 guarda la CLABE
    // ahí, y hasta hoy NUNCA llegaba a esta revisión — el revisor veía el banco vacío sobre un
    // negocio que sí lo había capturado. El checklist «Activar cobros» ya escribe los dos, así
    // que esto cubre a los locales que pasaron por V2 ANTES del cambio.
    const paymentInfo = (onboarding?.step8_paymentInfo as any) ?? (onboarding?.v2SetupData as any)?.step7 ?? null

    // Get approver name
    const approver = await prisma.staff.findUnique({
      where: { id: approvedById },
      select: { firstName: true, lastName: true, email: true },
    })

    const approverName = approver ? `${approver.firstName || ''} ${approver.lastName || ''}`.trim() || approver.email : approvedById

    // Generate Blumon Excel from KYC documents (Claude Vision extraction)
    let blumonExcelUrl: string | null = null
    try {
      logger.info(`📊 Generating Blumon Excel for venue ${venueId}...`)
      const excelResult = await generateBlumonExcel(
        {
          rfcDocumentUrl: venue.rfcDocumentUrl,
          idDocumentUrl: venue.idDocumentUrl,
        },
        {
          name: venue.name,
          slug: venue.slug,
          phone: ownerAssignment?.staff.phone || null,
          email: ownerAssignment?.staff.email || null,
          website: venue.website || null,
        },
      )

      if (excelResult.success && excelResult.excelUrl) {
        blumonExcelUrl = excelResult.excelUrl
        logger.info(`✅ Blumon Excel generated: ${blumonExcelUrl}`)
      } else {
        logger.warn(`⚠️ Could not generate Blumon Excel for venue ${venueId}`)
      }
    } catch (excelError) {
      logger.error(`Error generating Blumon Excel for venue ${venueId}:`, excelError)
      // Continue with email even if Excel generation fails
    }

    // Send to Blumon
    const success = await sendKycDocumentsToBlumon({
      venueName: venue.name,
      venueId: venue.id,
      venueSlug: venue.slug,
      entityType: venue.entityType as 'PERSONA_FISICA' | 'PERSONA_MORAL' | null,
      // El giro vive en el JSON del alta (`v2SetupData.step4`), no en una columna: el founder lo
      // pidió como texto libre para no tocar el esquema. Sin esta línea se captura y nadie lo ve.
      businessActivity: ((onboarding?.v2SetupData as any)?.step4?.businessActivity as string | undefined) ?? null,
      rfc: venue.rfc,
      clabe: paymentInfo?.clabe || null,
      bankName: paymentInfo?.bankName || null,
      accountHolder: paymentInfo?.accountHolder || null,
      ownerName: ownerAssignment
        ? `${ownerAssignment.staff.firstName || ''} ${ownerAssignment.staff.lastName || ''}`.trim() || 'No name'
        : 'No owner assigned',
      ownerEmail: ownerAssignment?.staff.email || 'No email',
      ownerPhone: ownerAssignment?.staff.phone || null,
      documents: {
        ineUrl: venue.idDocumentUrl,
        rfcDocumentUrl: venue.rfcDocumentUrl,
        comprobanteDomicilioUrl: venue.comprobanteDomicilioUrl,
        caratulaBancariaUrl: venue.caratulaBancariaUrl,
        actaConstitutivaUrl: venue.actaDocumentUrl,
        poderLegalUrl: venue.poderLegalUrl,
      },
      approvedBy: approverName,
      approvalDate: new Date(),
      blumonExcelUrl, // Include the generated Excel URL
    })

    if (success) {
      logger.info(`📧 KYC documents sent to Blumon for venue ${venueId}`)
    } else {
      logger.warn(`⚠️ KYC documents NOT sent to Blumon for venue ${venueId} (check BLUMON_KYC_EMAILS config)`)
    }
  } catch (error) {
    // Log error but don't throw - this should not block KYC approval
    logger.error(`Failed to send KYC documents to Blumon for venue ${venueId}:`, error)
  }
}

/**
 * Lo que escribe aprobar los documentos, igual con o sin procesador (hz:446f6f48:D1). Un negocio nuevo queda ACTIVE. Uno suspendido o
 * cerrado NO se reactiva: sólo se aprueban sus documentos; reactivarlo es otra decisión, con su propio botón. Se escribe sólo si el
 * estado y los documentos siguen como se leyeron: no pisa una suspensión que entró mientras tanto, y dos aprobaciones a la vez dejan una
 * sola (un asiento, un aviso y un correo al procesador).
 */
async function guardarDocumentosAprobados(
  db: Prisma.TransactionClient,
  venue: Pick<Venue, 'id' | 'status' | 'kycStatus'>,
  superadminId: string,
): Promise<Venue> {
  const ahora = new Date()
  try {
    return await db.venue.update({
      where: { id: venue.id, status: venue.status, kycStatus: venue.kycStatus },
      data: {
        kycStatus: 'VERIFIED',
        kycCompletedAt: ahora,
        kycVerifiedBy: superadminId,
        ...(!sigueSinOperar(venue.status) && {
          status: VenueStatus.ACTIVE,
          // «Desde cuándo está así» sólo se mueve si el estado cambia: con esa fecha se decide el cobro de una suspendida (hz:10fba840:D2)
          ...(venue.status !== VenueStatus.ACTIVE && { statusChangedAt: ahora, statusChangedBy: superadminId }),
          active: true, // Backwards compatibility
        }),
      },
    })
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
      throw new ConflictError('El estado del negocio cambió mientras lo aprobabas. Recarga la página y vuelve a intentarlo.')
    }
    throw error
  }
}

const sigueSinOperar = (status: VenueStatus) => NON_OPERATIONAL_VENUE_STATUSES.includes(status)

/** Bitácora y avisos. Al dueño de uno que sigue suspendido no se le avisa: el aviso lo manda a comprar su terminal para cobrar. */
async function registrarYAvisarAprobacion(venue: { id: string; name: string; status: VenueStatus }, superadminId: string): Promise<void> {
  const sinOperar = sigueSinOperar(venue.status)
  logAction({
    staffId: superadminId,
    venueId: venue.id,
    action: 'KYC_APPROVED',
    entity: 'Venue',
    entityId: venue.id,
    data: { previousStatus: venue.status, newStatus: sinOperar ? venue.status : VenueStatus.ACTIVE },
  })
  if (!sinOperar) await notifyVenueOwnerKycApproved(venue.id, venue.name)
  // Al equipo sí, siempre: de las terminales que ya pagó y esperaban esto; si está suspendido, dice que todavía no la envíen (hz:7ec64f51:D2).
  await avisarPedidosPorEnviar(venue.id)
}

/**
 * Simple KYC approval without processor assignment
 *
 * This is a simplified approval that just marks the venue as VERIFIED
 * without setting up payment processing. Use this for testing or when
 * processor setup will be done later.
 *
 * @param venueId - Venue ID to approve
 * @param superadminId - Superadmin user ID performing the action
 * @returns Updated venue
 */
export async function approveKyc(venueId: string, superadminId: string) {
  // Validate venue exists and can be approved
  const venue = await prisma.venue.findUnique({
    where: { id: venueId },
  })

  if (!venue) {
    throw new NotFoundError(`Venue ${venueId} not found`)
  }

  if (venue.kycStatus === 'VERIFIED') {
    throw new BadRequestError(`Venue ${venueId} KYC is already verified`)
  }

  if (venue.kycStatus === 'REJECTED') {
    throw new BadRequestError(`Venue ${venueId} KYC was rejected. Cannot approve.`)
  }

  logger.info(`✅ Approving KYC for venue ${venueId} by superadmin ${superadminId}`)

  // Note: Demo data cleanup is now done in convertDemoVenue (when user submits KYC docs)
  // We don't clean here because user might have added real data while waiting for approval

  const updatedVenue = await guardarDocumentosAprobados(prisma, venue, superadminId)

  logger.info(`✅ KYC approved successfully for venue ${venueId} (${venue.status} → ${updatedVenue.status})`)

  await registrarYAvisarAprobacion(venue, superadminId)

  // Send KYC documents to Blumon (fire-and-forget, doesn't block approval)
  sendKycToBlumonAfterApproval(venueId, superadminId).catch(() => {
    // Error already logged inside the function
  })

  return updatedVenue
}

/**
 * Assign payment processor and create MerchantAccount
 *
 * This is called by Superadmin after reviewing KYC documents.
 * It:
 * 1. Creates MerchantAccount with processor + CLABE + credentials
 * 2. Creates ProviderCostStructure (processor's costs)
 * 3. Creates VenuePricingStructure (venue's rates)
 * 4. Creates VenuePaymentConfig (links venue to merchant account)
 * 5. Updates venue kycStatus to VERIFIED
 *
 * @param venueId - Venue ID to approve
 * @param superadminId - Superadmin user ID performing the action
 * @param processorData - Payment processor assignment data
 * @returns Created MerchantAccount
 */
export async function assignProcessorAndApproveKyc(
  venueId: string,
  superadminId: string,
  processorData: {
    /** Candado de posiciones (tarifa al comercio, paso 1): si el negocio heredaba cuentas de su organización. */
    positionConfirmations?: ConfirmacionDePosiciones
    providerId: string // Payment provider ID (Blumon, Menta, etc.)
    externalMerchantId: string // Merchant ID from processor
    displayName: string // e.g., "Cuenta Principal", "Cuenta Operativa"
    credentials: Record<string, any> // API keys, credentials (will be encrypted)
    providerConfig?: Record<string, any> // Provider-specific config

    // CLABE from onboarding (will be stored in MerchantAccount)
    clabeNumber: string
    bankName: string
    accountHolder: string

    // Cost structure (what the processor charges Avoqado)
    providerCosts: {
      debitRate: number // e.g., 0.025 (2.5%)
      creditRate: number // e.g., 0.029 (2.9%)
      amexRate: number // e.g., 0.035 (3.5%)
      internationalRate: number // e.g., 0.04 (4%)
      includesTax?: boolean | null
      taxRate?: number
      fixedCostPerTransaction: number // e.g., 3.00 MXN
    }

    // Pricing structure (what the venue pays)
    venuePricing: {
      debitRate: number // e.g., 0.03 (3%)
      creditRate: number // e.g., 0.035 (3.5%)
      amexRate: number // e.g., 0.04 (4%)
      internationalRate: number // e.g., 0.045 (4.5%)
      includesTax?: boolean | null
      taxRate?: number
      fixedFeePerTransaction: number // e.g., 4.00 MXN
    }
  },
) {
  // Validate venue exists and is pending review
  const venue = await prisma.venue.findUnique({
    where: { id: venueId },
  })

  if (!venue) {
    throw new NotFoundError(`Venue ${venueId} not found`)
  }

  if (venue.kycStatus === 'VERIFIED') {
    throw new BadRequestError(`Venue ${venueId} KYC is already verified`)
  }

  if (venue.kycStatus === 'REJECTED') {
    throw new BadRequestError(`Venue ${venueId} KYC was rejected. Cannot approve.`)
  }

  logger.info(`🔍 Assigning processor to venue ${venueId}:`, {
    providerId: processorData.providerId,
    merchantId: processorData.externalMerchantId,
    superadminId,
  })

  // Note: Demo data cleanup is now done in convertDemoVenue (when user submits KYC docs)
  // We don't clean here because user might have added real data while waiting for approval

  // Use transaction to ensure atomicity
  const result = await prisma.$transaction(async tx => {
    // Candado de posiciones PRIMERO (Codex p12-r3 #3): antes de insertar la tarifa, que apunta al negocio.
    await tomarCandado(tx, { venueId })
    // fe2b91 (Codex r3 #2): al convertir el demo, una principal REAL ya no se borra; aquí se crearía una segunda configuración
    // (venueId es único) y la base tumbaría la aprobación con un error sin texto. Se dice qué hacer.
    if (await tx.venuePaymentConfig.findUnique({ where: { venueId }, select: { id: true } })) {
      throw new BadRequestError(
        'Este negocio ya tiene su propia cuenta de cobro. Apruébalo sin asignar procesador o cambia la cuenta en «Cuentas de cobro».',
      )
    }
    // 1. Create MerchantAccount with CLABE
    const merchantAccount = await tx.merchantAccount.create({
      data: {
        providerId: processorData.providerId,
        externalMerchantId: processorData.externalMerchantId,
        displayName: processorData.displayName,
        active: true,
        displayOrder: 0, // Primary account

        // CLABE information
        clabeNumber: processorData.clabeNumber,
        bankName: processorData.bankName,
        accountHolder: processorData.accountHolder,

        // Encrypted credentials (TODO: Implement proper encryption)
        credentialsEncrypted: processorData.credentials as Prisma.InputJsonValue,

        // Provider-specific config
        providerConfig: (processorData.providerConfig || {}) as Prisma.InputJsonValue,
      },
    })

    logger.info(`✅ Created MerchantAccount ${merchantAccount.id} for venue ${venueId}`)

    // 2. Create ProviderCostStructure (what processor charges Avoqado)
    await tx.providerCostStructure.create({
      data: {
        providerId: processorData.providerId,
        merchantAccountId: merchantAccount.id,
        debitRate: processorData.providerCosts.debitRate,
        creditRate: processorData.providerCosts.creditRate,
        amexRate: processorData.providerCosts.amexRate,
        internationalRate: processorData.providerCosts.internationalRate,
        // Persistir flag tax/IVA si el front lo envió (default null = legacy).
        includesTax: processorData.providerCosts.includesTax ?? null,
        ...(processorData.providerCosts.taxRate !== undefined ? { taxRate: processorData.providerCosts.taxRate } : {}),
        fixedCostPerTransaction: processorData.providerCosts.fixedCostPerTransaction,
        effectiveFrom: new Date(),
      },
    })

    logger.info(`✅ Created ProviderCostStructure for MerchantAccount ${merchantAccount.id}`)

    // 3. Create VenuePricingStructure (what venue pays)
    await tx.venuePricingStructure.create({
      data: {
        venueId,
        accountType: 'PRIMARY', // This is the primary account
        debitRate: processorData.venuePricing.debitRate,
        creditRate: processorData.venuePricing.creditRate,
        amexRate: processorData.venuePricing.amexRate,
        internationalRate: processorData.venuePricing.internationalRate,
        includesTax: processorData.venuePricing.includesTax ?? null,
        ...(processorData.venuePricing.taxRate !== undefined ? { taxRate: processorData.venuePricing.taxRate } : {}),
        fixedFeePerTransaction: processorData.venuePricing.fixedFeePerTransaction,
        effectiveFrom: new Date(),
      },
    })

    logger.info(`✅ Created VenuePricingStructure for venue ${venueId}`)

    // 4. Create VenuePaymentConfig (links venue to merchant account)
    // Candado de posiciones (tarifa al comercio, paso 1): si el negocio heredaba cuentas de su organización, crear la suya con
    // sólo PRIMARY las quita (Codex p12-r1 #3) y eso se tiene que confirmar. La tarifa PRIMARY del paso 3 cuenta como capturada.
    await exigirConfirmacionDePosiciones(tx, {
      objetivo: { venueId },
      siguiente: { PRIMARY: merchantAccount.id, SECONDARY: null, TERTIARY: null },
      tarifaCapturada: ['PRIMARY'],
      cuentaAnteriorYaVerificada: true,
      confirmaciones: processorData.positionConfirmations,
    })
    await tx.venuePaymentConfig.create({
      data: {
        venueId,
        primaryAccountId: merchantAccount.id,
      },
    })

    logger.info(`✅ Created VenuePaymentConfig for venue ${venueId}`)

    // 5. Update venue KYC status to VERIFIED and activate venue (unless suspended or closed)
    const aprobado = await guardarDocumentosAprobados(tx, venue, superadminId)

    logger.info(`✅ Updated venue ${venueId}: kycStatus=VERIFIED, status=${aprobado.status}`)

    return merchantAccount
  })

  await registrarYAvisarAprobacion(venue, superadminId)

  // Send KYC documents to Blumon (fire-and-forget, doesn't block approval)
  sendKycToBlumonAfterApproval(venueId, superadminId).catch(() => {
    // Error already logged inside the function
  })

  return result
}

/**
 * Reject KYC for a venue
 *
 * @param venueId - Venue ID to reject
 * @param superadminId - Superadmin user ID performing the action
 * @param rejectionReason - Reason for rejection
 * @param rejectedDocuments - Optional array of specific document keys that were rejected (e.g., ["ineUrl", "rfcDocumentUrl"])
 * @returns Updated venue
 */
export async function rejectKyc(venueId: string, superadminId: string, rejectionReason: string, rejectedDocuments?: string[]) {
  // Validate venue exists
  const venue = await prisma.venue.findUnique({
    where: { id: venueId },
  })

  if (!venue) {
    throw new NotFoundError(`Venue ${venueId} not found`)
  }

  if (venue.kycStatus === 'VERIFIED') {
    throw new BadRequestError(`Venue ${venueId} KYC is already verified. Cannot reject.`)
  }

  logger.info(`❌ Rejecting KYC for venue ${venueId}:`, {
    superadminId,
    reason: rejectionReason,
    rejectedDocuments: rejectedDocuments || 'all documents',
  })

  // Sólo cambia el estado de sus DOCUMENTOS, no el del negocio: `statusChangedAt` no se toca (hz:10fba840:D2)
  const updatedVenue = await prisma.venue.update({
    where: { id: venueId },
    data: {
      kycStatus: 'REJECTED',
      kycRejectionReason: rejectionReason,
      kycRejectedDocuments: rejectedDocuments || [], // Empty array means all documents rejected
      kycVerifiedBy: superadminId,
    },
  })

  logAction({
    staffId: superadminId,
    venueId,
    action: 'KYC_REJECTED',
    entity: 'Venue',
    entityId: venueId,
    data: { reason: rejectionReason },
  })

  logger.info(`✅ Venue ${venueId} KYC rejected${rejectedDocuments ? ` (specific documents: ${rejectedDocuments.join(', ')})` : ''}`)

  // Notify venue owner about KYC rejection
  await notifyVenueOwnerKycRejected(venueId, venue.name, rejectionReason, rejectedDocuments)

  return updatedVenue
}

/**
 * Update KYC status to IN_REVIEW
 *
 * This is called when Superadmin starts reviewing a venue's KYC.
 *
 * @param venueId - Venue ID
 * @param superadminId - Superadmin user ID
 * @returns Updated venue
 */
export async function markKycInReview(venueId: string, superadminId: string) {
  const venue = await prisma.venue.findUnique({
    where: { id: venueId },
  })

  if (!venue) {
    throw new NotFoundError(`Venue ${venueId} not found`)
  }

  if (venue.kycStatus !== 'PENDING_REVIEW') {
    throw new BadRequestError(`Venue ${venueId} is not pending review`)
  }

  const updatedVenue = await prisma.venue.update({
    where: { id: venueId },
    data: {
      kycStatus: 'IN_REVIEW',
      kycVerifiedBy: superadminId, // Tracks who started the review
    },
  })

  logAction({
    staffId: superadminId,
    venueId,
    action: 'KYC_IN_REVIEW',
    entity: 'Venue',
    entityId: venueId,
  })

  logger.info(`🔍 Venue ${venueId} KYC marked as IN_REVIEW by superadmin ${superadminId}`)

  // Notify venue owner that KYC is under review
  await notifyVenueOwnerKycInReview(venueId, venue.name)

  return updatedVenue
}

/**
 * Notification Functions
 */

/**
 * Un negocio envió sus documentos: al dueño, su «Recibimos tus documentos» (hz:7ec64f51:D1); al equipo, UN correo interno a toda la
 * lista y la campana de cada superadmin (hz:7ec64f51:D6: el correo salía una vez por superadmin). Nunca lanza, y si falla una parte
 * las demás salen igual.
 *
 * @param venueId - Venue ID
 * @param venueName - Venue name
 */
export async function notifySuperadminsNewKycSubmission(venueId: string, venueName: string): Promise<void> {
  await notifyVenueOwnerKycSubmitted(venueId, venueName)

  let superadmins: { staffId: string; staff: { email: string } }[] = []
  try {
    superadmins = await prisma.staffVenue.findMany({
      where: { role: 'SUPERADMIN', active: true },
      select: { staffId: true, staff: { select: { email: true } } },
      distinct: ['staffId'], // un superadmin puede estar en varias sucursales
    })
  } catch (error) {
    logger.error('Failed to read superadmins for new KYC submission:', error)
  }

  const actionUrl = `/superadmin/kyc/${venueId}`
  await correoInternoDeDocumentos(
    venueId,
    venueName,
    actionUrl,
    superadmins.map(sa => sa.staff.email),
  )

  for (const { staffId } of superadmins) {
    try {
      await notificationService.sendNotification({
        recipientId: staffId,
        type: NotificationType.NEW_KYC_SUBMISSION,
        title: '🆕 Documentos por revisar',
        message: `${venueName} envió sus documentos para activar cobros.`,
        actionUrl,
        actionLabel: 'Revisar documentos',
        entityType: 'Venue',
        entityId: venueId,
        metadata: { venueName, venueId },
        priority: NotificationPriority.HIGH,
        channels: [NotificationChannel.IN_APP], // el correo ya salió arriba, uno para todos
      })
    } catch (error) {
      logger.error(`Failed to notify superadmin ${staffId} about new KYC submission:`, error)
    }
  }
}

/** Va siempre al alias de altas, aunque no haya superadmins, y NUNCA al dueño: es el correo interno. No lanza. */
async function correoInternoDeDocumentos(venueId: string, venueName: string, actionUrl: string, superadmins: string[]): Promise<void> {
  try {
    const alias = process.env.ONBOARDING_NOTIFICATIONS_EMAIL || 'onboarding@avoqado.io'
    const recipients = filterDeliverableRecipients([...new Set([alias, ...superadmins])], 'kycSubmissionNotification')
    if (recipients.length === 0) {
      logger.warn('📧 No deliverable recipients for KYC submission notification', { venueId })
      return
    }

    // Una PAX sólo cobra con Blumon y una NexGo sólo con AngelPay: quien aprueba elige el procesador de la que ya pagó.
    const pagados = await prisma.terminalOrder
      .findMany({
        where: { venueId, paymentStatus: 'PAID', fulfillmentStatus: 'AWAITING_SERIALS' },
        select: { items: { select: { productName: true, quantity: true } } },
        take: 50,
      })
      .catch(() => []) // un dato de más no puede dejar al equipo sin su aviso

    await sendKycSubmissionNotification({
      venueName,
      venueId,
      actionUrl,
      recipients,
      terminalPagada: pagados.flatMap(p => p.items.map(i => `${i.productName} × ${i.quantity}`)).join(', ') || undefined,
    })
  } catch (error) {
    logger.error(`Failed to send internal KYC submission email for venue ${venueId}:`, error)
  }
}

type AvisoAlDueno = {
  type: NotificationType
  title: string
  message: string
  /** Relativa al panel (`/venues/<slug>/…`; el correo le pone el dominio) o completa. */
  actionUrl: string
  /** A dónde va el botón del correo, si no es el mismo lugar que en la campana. */
  emailActionUrl?: string
  actionLabel: string
  priority?: NotificationPriority
  channels?: NotificationChannel[]
  metadata?: Record<string, unknown>
}

/**
 * Los avisos de documentos para el dueño (hz:7ec64f51:D1): en español y sin «KYC», que él no conoce. Textos aprobados por el founder el
 * 23-dic-2026 (docs/audit/2026-12-22-correos-de-square/ del workspace). Nunca lanza: un aviso no puede tumbar la revisión.
 */
async function avisarAlDueno(
  venueId: string,
  armar: (venue: { slug: string; type: VenueType }, dueno: { staffId: string }) => AvisoAlDueno | Promise<AvisoAlDueno>,
): Promise<void> {
  try {
    const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { slug: true, type: true } })
    const owner = venue && (await duenoDeLosAvisos(venueId))
    if (!owner) {
      logger.warn(`No owner found for venue ${venueId} to notify about its documents`)
      return
    }
    const aviso = await armar(venue, owner)
    await notificationService.sendNotification({
      recipientId: owner.staffId,
      venueId,
      entityType: 'Venue',
      entityId: venueId,
      priority: NotificationPriority.HIGH,
      channels: [NotificationChannel.IN_APP, NotificationChannel.EMAIL],
      ...aviso,
      metadata: { venueId, ...aviso.metadata },
    })
    logger.info(`✅ Notified venue owner (${aviso.type}) for venue ${venueId}`)
  } catch (error) {
    logger.error(`Failed to notify venue owner about documents for venue ${venueId}:`, error)
  }
}

export async function notifyVenueOwnerKycSubmitted(venueId: string, venueName: string): Promise<void> {
  await avisarAlDueno(venueId, venue => {
    const video = videoParaEmpezar(venue.type)
    return {
      type: NotificationType.KYC_IN_REVIEW,
      title: 'Recibimos tus documentos',
      message:
        `Ya tenemos los documentos de ${venueName}. Una persona de nuestro equipo los va a revisar; normalmente tarda de 1 a 2 días hábiles.\n\n` +
        'No tienes que hacer nada más. Te escribimos en cuanto estén aprobados o si necesitamos que cambies alguno.\n\n' +
        'Mientras tanto ya puedes vender en efectivo. Empieza con este video:',
      actionUrl: video.url,
      actionLabel: `▶ ${video.titulo} (${video.duracion})`,
      metadata: { venueName },
    }
  })
}

export async function notifyVenueOwnerKycApproved(venueId: string, venueName: string): Promise<void> {
  await avisarAlDueno(venueId, async venue => {
    // No decir «ya puedes cobrar»: sus papeles van al procesador DESPUÉS de aprobar, y su cuenta de cobros se abre luego.
    const base = { type: NotificationType.KYC_APPROVED, title: 'Tus documentos quedaron aprobados', metadata: { venueName } }
    const listo = `¡Listo! Los documentos de ${venueName} quedaron aprobados.`
    const pedido = await prisma.terminalOrder.findFirst({
      where: { venueId, paymentStatus: 'PAID', fulfillmentStatus: 'AWAITING_SERIALS' },
      orderBy: { createdAt: 'desc' },
    })
    // Devuelto o en disputa no va a salir: no se le promete el envío. Si Stripe no contesta, se le avisa como siempre.
    const freno = pedido && (await porQueNoSale(pedido).catch(() => null))
    if (pedido && !freno) {
      return {
        ...base,
        message: `${listo}\n\nYa podemos preparar el envío de tu terminal. Te avisamos cuando salga; mientras te llega, terminamos de abrir tu cuenta de cobros.`,
        actionUrl: `/venues/${venue.slug}/devices/orders/${pedido.id}`,
        actionLabel: 'Ver mi pedido',
      }
    }
    // Eligió SPEI y su pago va en camino: ofrecerle «Comprar mi terminal» lo haría pagar dos veces.
    const porConfirmar = await prisma.terminalOrder.findFirst({
      where: { venueId, paymentMethod: 'SPEI', paymentStatus: { in: ['PROOF_UPLOADED', 'AWAITING_PROOF', 'REJECTED'] } },
      select: { id: true, paymentStatus: true },
      orderBy: { createdAt: 'desc' },
    })
    if (porConfirmar) {
      return {
        ...base,
        message:
          porConfirmar.paymentStatus === 'PROOF_UPLOADED'
            ? `${listo}\n\nYa tenemos el comprobante de tu terminal: en cuanto confirmemos tu pago la enviamos. No tienes que pagar otra vez.`
            : `${listo}\n\nTu pedido de terminal espera tu transferencia. Si ya la hiciste, sube tu comprobante; no pagues otra vez.`,
        actionUrl: `/venues/${venue.slug}/devices/orders/${porConfirmar.id}`,
        actionLabel: 'Ver mi pedido',
      }
    }
    // Sólo las de cobro: una tableta con el POS no cobra con tarjeta y no quita la oferta.
    if ((freno && !freno.devuelto) || (await prisma.terminal.count({ where: { venueId, type: 'TPV_ANDROID' } }))) {
      return {
        ...base,
        message: `${listo}\n\nNosotros terminamos de abrir tu cuenta de cobros y te avisamos cuando ya puedas cobrar con tarjeta.`,
        actionUrl: `/venues/${venue.slug}/home`,
        actionLabel: 'Ir a mi panel',
      }
    }
    const vencido = await prisma.terminalOrder.findFirst({
      where: { venueId, paymentMethod: 'SPEI', paymentStatus: 'EXPIRED' },
      select: { id: true },
      orderBy: { createdAt: 'desc' },
    })
    if (vencido) {
      return {
        ...base,
        message: `${listo}\n\nTu pedido de terminal venció sin tu comprobante. Si ya transferiste, no vuelvas a pagar: escríbenos a hola@avoqado.io con tu comprobante. Si no, puedes hacer otro pedido cuando quieras.`,
        actionUrl: `/venues/${venue.slug}/devices/orders/${vencido.id}`,
        actionLabel: 'Ver mi pedido',
      }
    }
    return {
      ...base,
      message: `${listo}\n\nEl siguiente paso es tu terminal. Mientras te llega, nosotros terminamos de abrir tu cuenta de cobros.\n\n¿No sabes cuál te conviene? Escríbenos y te ayudamos.\n\nEn este video ves cómo pedirla: ${VIDEO.terminal.url}`,
      actionUrl: `/venues/${venue.slug}/devices?action=buy`,
      actionLabel: 'Comprar mi terminal',
    }
  })
}

/** Las llaves que manda la revisión, dichas como las conoce el dueño (las mismas palabras de la bienvenida). */
const NOMBRE_DEL_DOCUMENTO: Record<string, string> = {
  ineUrl: 'Identificación oficial',
  rfcDocumentUrl: 'Constancia de Situación Fiscal',
  taxDocumentUrl: 'Constancia de Situación Fiscal',
  comprobanteDomicilioUrl: 'Comprobante de domicilio',
  caratulaBancariaUrl: 'Carátula de tu estado de cuenta',
  actaDocumentUrl: 'Acta constitutiva',
  poderLegalUrl: 'Poder de quien firma',
}

export async function notifyVenueOwnerKycRejected(
  venueId: string,
  venueName: string,
  rejectionReason: string,
  rejectedDocuments: string[] = [],
): Promise<void> {
  const cuales = [...new Set(rejectedDocuments.map(d => NOMBRE_DEL_DOCUMENTO[d]).filter(Boolean))]
  const uno = cuales.length === 1
  await avisarAlDueno(venueId, (venue, dueno) => ({
    type: NotificationType.KYC_REJECTED,
    title: uno ? 'Necesitamos otra vez un documento' : 'Necesitamos otra vez tus documentos',
    message:
      `Revisamos los documentos de ${venueName} y hay algo que no pudimos aceptar.\n\n` +
      (cuales.length ? `Por cambiar: ${cuales.join(', ')}\n` : '') +
      `Motivo: ${rejectionReason}\n\n` +
      `Sube ${uno ? 'uno nuevo' : 'los nuevos'} y toca «Enviar a Revisión».` +
      (cuales.length ? ' Los demás están bien, no hace falta mandarlos otra vez.' : ''),
    actionUrl: `/venues/${venue.slug}/settings/local/documents`,
    emailActionUrl: ligaDeDocumentos(venueId, dueno.staffId), // sin entrar al panel (hz:7ec64f51:D4)
    actionLabel: uno ? 'Subirlo de nuevo' : 'Subirlos de nuevo',
    priority: NotificationPriority.URGENT,
    metadata: { venueName, rejectionReason },
  }))
}

export async function notifyVenueOwnerKycInReview(venueId: string, venueName: string): Promise<void> {
  await avisarAlDueno(venueId, venue => ({
    type: NotificationType.KYC_IN_REVIEW,
    title: 'Estamos revisando tus documentos',
    message: `Nuestro equipo ya está revisando los documentos de ${venueName}. Te avisamos en cuanto terminemos.`,
    actionUrl: `/venues/${venue.slug}/settings/local/documents`,
    actionLabel: 'Ver mis documentos',
    priority: NotificationPriority.NORMAL,
    channels: [NotificationChannel.IN_APP],
    metadata: { venueName },
  }))
}
