/**
 * Venue KYC Service (Dashboard)
 *
 * Handles venue owner KYC operations (resubmitting documents after rejection)
 */

import crypto from 'crypto'
import { Prisma, type Venue } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { CON_DOCUMENTOS_KYC } from '@/utils/documentosKyc'
import logger from '@/config/logger'
import { uploadFileToStorage, buildStoragePath } from '@/services/storage.service'

import { notifySuperadminsNewKycSubmission } from '@/services/superadmin/kycReview.service'
import { sendKycDocumentUploadedNotification } from '@/services/resend.service'
import { BadRequestError, ConflictError, ForbiddenError } from '@/errors/AppError'
import {
  esDuenoDeLaOrgEnSuSesion,
  esSesionDelPanel,
  exigirSesionDePersona,
  SesionDelPanel,
} from '@/services/access/duenoDeEstaOrganizacion'
import { esSuperadminDeLaSesion } from '@/services/access/rolVigente'
import { MASTER_ADMIN_PRINCIPAL_ID } from '@/lib/authPrincipals'
import { logAction } from './activity-log.service'
import { auditarAccesoNegado } from './accesoNegado'

/** Lo que la puerta necesita de la sesión para el respaldo «dueño de la organización» (hz:34572469:D1). */
type SesionDeKyc = SesionDelPanel

export interface UploadedFile {
  buffer: Buffer
  originalname: string
  mimetype: string
}

type DocumentosDelNegocio = Pick<
  Venue,
  'idDocumentUrl' | 'rfcDocumentUrl' | 'comprobanteDomicilioUrl' | 'caratulaBancariaUrl' | 'actaDocumentUrl' | 'poderLegalUrl'
>
/** Lo que hace falta para guardar o enviar. Lo lee quien ya comprobó el permiso. */
export type NegocioConDocumentos = DocumentosDelNegocio &
  Pick<Venue, 'id' | 'name' | 'slug' | 'kycStatus' | 'kycRejectedDocuments' | 'entityType'>
/** Una persona en su panel, o el dueño con la liga privada de su correo (hz:7ec64f51:D4). */
export interface QuienLoManda {
  staffId: string
  porLiga?: true
}
export const DOCUMENTOS_YA_ENVIADOS = 'DOCUMENTOS_YA_ENVIADOS'

// Document key to Prisma field mapping
export const DOCUMENT_KEY_TO_PRISMA: Record<string, keyof DocumentosDelNegocio | 'taxDocumentUrl'> = {
  ineUrl: 'idDocumentUrl',
  taxDocumentUrl: 'taxDocumentUrl',
  actaDocumentUrl: 'actaDocumentUrl',
  rfcDocumentUrl: 'rfcDocumentUrl',
  comprobanteDomicilioUrl: 'comprobanteDomicilioUrl',
  caratulaBancariaUrl: 'caratulaBancariaUrl',
  poderLegalUrl: 'poderLegalUrl',
}

// Document key to human label — what a person reads in the notification email.
const DOCUMENT_KEY_TO_LABEL: Record<string, string> = {
  ineUrl: 'INE',
  taxDocumentUrl: 'Constancia de Situación Fiscal',
  actaDocumentUrl: 'Acta Constitutiva',
  rfcDocumentUrl: 'RFC',
  comprobanteDomicilioUrl: 'Comprobante de Domicilio',
  caratulaBancariaUrl: 'Carátula Bancaria',
  poderLegalUrl: 'Poder Legal',
}

// Document key to clean file name mapping
const DOCUMENT_KEY_TO_NAME: Record<string, string> = {
  ineUrl: 'INE',
  taxDocumentUrl: 'Constancia_Situacion_Fiscal',
  actaDocumentUrl: 'Acta_Constitutiva',
  rfcDocumentUrl: 'RFC',
  comprobanteDomicilioUrl: 'Comprobante_Domicilio',
  caratulaBancariaUrl: 'Caratula_Bancaria',
  poderLegalUrl: 'Poder_Legal',
}

/**
 * ¿Pasa como superadmin? Lo que dice la BASE hoy, no el rol del token (vive 24 h). Una excepción: el acceso de emergencia
 * (login maestro por TOTP) no es una persona de la base, su usuario es el sintético `MASTER_ADMIN` y nunca tiene fila.
 */
async function esSuperadminDeKyc(userId: string, role?: string): Promise<boolean> {
  if (userId === MASTER_ADMIN_PRINCIPAL_ID && role === 'SUPERADMIN') return true
  return esSuperadminDeLaSesion({ userId, role })
}

/**
 * ¿Puede ver las ligas de los documentos del KYC de esta sucursal? (hz:9ec1f8a5:D2) La misma puerta que subirlos y
 * enviarlos: superadmin (según la base), dueño o administrador activo de la sucursal, o dueño de su organización, y sólo
 * desde su sesión del panel. Cualquier otro (mesero, cajera, gerente, una terminal) recibe la ficha sin ellas.
 */
export async function puedeVerDocumentosKyc(
  venueId: string,
  sesion: (SesionDeKyc & { role?: string }) | undefined | null,
): Promise<boolean> {
  const userId = sesion?.userId
  if (!userId) return false
  // Un aparato o la ayuda por WhatsApp nunca, aunque diga SUPERADMIN (hz:9ec1f8a5:D4). «Ver como» se niega más abajo.
  if (sesion?.terminalSerialNumber || sesion?.origen || sesion?.venueId === 'support-personal') return false
  if (await esSuperadminDeKyc(userId, sesion?.role)) return true
  // Sólo desde el DASHBOARD de la propia persona: una sesión de aparato por PIN (TPV, POS), «Ver como» o la ayuda por
  // WhatsApp reciben la ficha sin las ligas aunque sea un ADMIN (Codex r1 de D2).
  if (!esSesionDelPanel(sesion!)) return false
  const venue = await prisma.venue.findUnique({
    where: { id: venueId },
    select: {
      organizationId: true,
      staff: {
        where: { staffId: userId, role: { in: ['OWNER', 'ADMIN'] }, active: true, staff: { active: true } },
        select: { id: true },
        take: 1,
      },
    },
  })
  if (!venue) return false
  if (venue.staff.length > 0) return true
  return esDuenoDeLaOrgEnSuSesion(sesion, venue.organizationId)
}

/**
 * Upload a single KYC document (auto-save)
 *
 * This saves the document immediately without changing KYC status.
 * KYC status changes to PENDING_REVIEW only when user explicitly submits.
 *
 * @param venueId - Venue ID
 * @param userId - User ID
 * @param documentKey - The document field key (e.g., 'ineUrl', 'rfcDocumentUrl')
 * @param file - Uploaded file from multer
 * @param userRole - User's system role (SUPERADMIN bypasses venue staff check)
 */
export async function uploadSingleKycDocument(
  venueId: string,
  userId: string,
  documentKey: string,
  file: UploadedFile,
  userRole?: string,
  sesion?: SesionDeKyc,
) {
  try {
    exigirSesionDePersona(sesion) // los documentos del KYC no se suben desde un aparato (hz:9ec1f8a5:D4)
    // Validate document key
    const prismaField = DOCUMENT_KEY_TO_PRISMA[documentKey]
    if (!prismaField) {
      throw new BadRequestError(`Invalid document key: ${documentKey}`)
    }

    // SUPERADMIN can upload for any venue — but «superadmin» is what the DATABASE says today, not the role written in the
    // token (it lives 24 h): someone whose superadmin was taken away, or who was deactivated, no longer passes (hz:0817eb11:D3).
    const isSuperadmin = await esSuperadminDeKyc(userId, userRole)

    // Get venue with staff assignments (only needed for non-superadmin)
    const venue = await prisma.venue.findUnique({
      where: { id: venueId },
      omit: CON_DOCUMENTOS_KYC, // para saber cuáles faltan (hz:9ec1f8a5:D2)
      include: {
        staff: isSuperadmin
          ? undefined
          : {
              where: {
                staffId: userId,
                role: { in: ['OWNER', 'ADMIN'] },
                active: true,
                // The person must still be active too: a deactivated one keeps their rows (hz:0817eb11:D3)
                staff: { active: true },
              },
            },
      },
    })

    if (!venue) {
      throw new BadRequestError('Venue not found')
    }

    // Verify user has permission (superadmin or venue owner/admin)
    if (
      !isSuperadmin &&
      (!venue.staff || venue.staff.length === 0) &&
      !(await esDuenoDeLaOrgEnSuSesion({ ...sesion, userId }, venue.organizationId))
    ) {
      auditarAccesoNegado({ staffId: userId, venueId, entity: 'kyc', reason: 'UPLOAD_NOT_OWNER_OR_ADMIN' })
      throw new ForbiddenError('Solo el dueño o un administrador de este negocio puede subir sus documentos')
    }

    // Uploading a document is allowed in EVERY KYC status, on purpose.
    //
    // The KYC is often approved by hand before the venue has finished sending its papers —
    // so the venue ends up VERIFIED with documents still missing. Blocking the upload there
    // (what this code used to do) left the business with no way in at all: it could not
    // upload, and it had nothing to resubmit. Two real attempts failed that way on
    // 2026-08-12.
    //
    // This is safe because an upload does NOT touch `kycStatus` — a manual approval stays
    // approved. Every upload writes an ActivityLog row and mails the document to the
    // onboarding inbox, so a late change is visible rather than silent.
    return await guardarDocumento(venue, documentKey, file, { staffId: userId })
  } catch (error) {
    logger.error(`Failed to upload KYC document ${documentKey} for venue ${venueId}:`, error)
    throw error
  }
}

/** Guarda UN documento en la ficha del negocio. Quien llama ya comprobó el permiso; no cambia `kycStatus`. */
export async function guardarDocumento(venue: NegocioConDocumentos, documentKey: string, file: UploadedFile, quien: QuienLoManda) {
  const venueId = venue.id
  const prismaField = DOCUMENT_KEY_TO_PRISMA[documentKey]
  if (!prismaField) throw new BadRequestError(`Invalid document key: ${documentKey}`)

  // Tras un rechazo sólo se cambia lo rechazado. Uno que FALTA sí se sube: sin eso, un negocio rechazado sin haber mandado todo se
  // quedaba sin poder completarlo.
  const rejectedDocs = venue.kycRejectedDocuments || []
  if (
    venue.kycStatus === 'REJECTED' &&
    rejectedDocs.length > 0 &&
    !rejectedDocs.includes(documentKey) &&
    venue[prismaField as 'idDocumentUrl']
  ) {
    throw new BadRequestError('Ese documento ya está bien. Sólo cambia los que te pedimos otra vez.')
  }

  logger.info(`📄 Uploading single KYC document for venue: ${venue.name} (${venueId}) - ${documentKey}`)

  // Determine file extension
  const extension = file.originalname.split('.').pop()?.toLowerCase() || 'pdf'
  const cleanName = DOCUMENT_KEY_TO_NAME[documentKey] || documentKey

  // Upload to Firebase Storage (path: {env}/venues/{slug}/kyc/{documentName}.{ext}). Por la liga lleva nombre único: si otro teléfono ya
  // envió, el archivo que está en revisión no se pisa aunque la ficha rechace éste.
  // ponytail: el que se reemplaza queda suelto en el almacén (su dirección pudo copiarse a otra sucursal); bórralo cuando sean privados.
  const nombre = quien.porLiga ? `${cleanName}-${crypto.randomBytes(8).toString('hex')}` : cleanName
  const filePath = buildStoragePath(`venues/${venue.slug}/kyc/${nombre}.${extension}`)
  const downloadUrl = await uploadFileToStorage(file.buffer, filePath, file.mimetype)

  // Update venue with new document URL. La liga nunca cambia algo ya enviado o aprobado: sólo si sigue como se leyó.
  const updatedVenue = await prisma.venue
    .update({
      where: { id: venueId, ...(quien.porLiga && { kycStatus: venue.kycStatus }) },
      data: { [prismaField]: downloadUrl },
    })
    .catch(siYaCambio)

  // Se espera: tras un rechazo, la liga sabe por aquí cuáles ya se volvieron a subir.
  await logAction({
    staffId: quien.staffId,
    venueId,
    action: 'KYC_DOCUMENT_UPLOADED',
    entity: 'Venue',
    entityId: venueId,
    data: { documentKey, ...(quien.porLiga && { via: 'LIGA_DEL_CORREO' }) },
  })

  logger.info(`  ✅ Uploaded ${cleanName}: ${downloadUrl}`)

  // Mail the document to the onboarding inbox, attached. Fire-and-forget and AFTER the
  // save: the document is already stored, so a mail failure must never turn a successful
  // upload into an error for the venue.
  void sendKycDocumentUploadedNotification({
    venueName: venue.name,
    venueId,
    venueSlug: venue.slug,
    documentKey,
    documentLabel: DOCUMENT_KEY_TO_LABEL[documentKey] || cleanName,
    kycStatus: venue.kycStatus,
    fileName: `${venue.slug}-${cleanName}.${extension}`,
    fileBuffer: file.buffer,
    mimeType: file.mimetype,
    downloadUrl,
    porLiga: quien.porLiga,
    reemplaza: Boolean(venue[prismaField as 'idDocumentUrl']),
  }).catch(error => logger.error('KYC document notification failed', { venueId, documentKey, error }))

  return {
    documentKey,
    url: downloadUrl,
    venue: updatedVenue,
  }
}

/** La escritura condicional no encontró al negocio como se leyó: otro ya envió, o el equipo ya lo revisó. */
function siYaCambio(error: unknown): never {
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025')
    throw new ConflictError('Los documentos de este negocio ya se enviaron o cambiaron. Recarga la página.', DOCUMENTOS_YA_ENVIADOS)
  throw error
}

/** Las columnas de los documentos obligatorios: 4, o 6 si es una empresa. */
export const documentosObligatorios = (entityType: Venue['entityType']): (keyof DocumentosDelNegocio)[] => [
  ...(entityType === 'PERSONA_MORAL' ? (['actaDocumentUrl', 'poderLegalUrl'] as const) : []),
  'idDocumentUrl',
  'rfcDocumentUrl',
  'comprobanteDomicilioUrl',
  'caratulaBancariaUrl',
]

/**
 * Submit KYC for review
 *
 * Changes status from NOT_SUBMITTED/REJECTED to PENDING_REVIEW
 * Validates all required documents are present.
 *
 * @param venueId - Venue ID
 * @param userId - User ID (must be venue owner)
 */
export async function submitKycForReview(venueId: string, userId: string, userRole?: string, sesion?: SesionDeKyc) {
  try {
    exigirSesionDePersona(sesion) // hz:9ec1f8a5:D4
    // SUPERADMIN can submit for any venue (read from the database, not the token: hz:0817eb11:D3)
    const isSuperadmin = await esSuperadminDeKyc(userId, userRole)

    // Get venue with staff assignments (only needed for non-superadmin)
    const venue = await prisma.venue.findUnique({
      where: { id: venueId },
      omit: CON_DOCUMENTOS_KYC, // las ligas del KYC (hz:9ec1f8a5:D2)
      include: {
        staff: isSuperadmin
          ? undefined
          : {
              where: {
                staffId: userId,
                role: { in: ['OWNER', 'ADMIN'] },
                active: true,
                // The person must still be active too: a deactivated one keeps their rows (hz:0817eb11:D3)
                staff: { active: true },
              },
            },
      },
    })

    if (!venue) {
      throw new BadRequestError('Venue not found')
    }

    // Verify user has permission (superadmin or venue owner/admin)
    if (
      !isSuperadmin &&
      (!venue.staff || venue.staff.length === 0) &&
      !(await esDuenoDeLaOrgEnSuSesion({ ...sesion, userId }, venue.organizationId))
    ) {
      auditarAccesoNegado({ staffId: userId, venueId, entity: 'kyc', reason: 'SUBMIT_NOT_OWNER_OR_ADMIN' })
      throw new ForbiddenError('Solo el dueño o un administrador de este negocio puede enviar sus documentos a revisión')
    }

    return await enviarARevision(venue, { staffId: userId })
  } catch (error) {
    logger.error(`Failed to submit KYC for venue ${venueId}:`, error)
    throw error
  }
}

/** Pasa los documentos a revisión, una sola vez, y avisa. Quien llama ya comprobó el permiso. */
export async function enviarARevision(venue: NegocioConDocumentos, quien: QuienLoManda) {
  const venueId = venue.id

  // Verify venue KYC is in a status that allows submission
  if (venue.kycStatus !== 'REJECTED' && venue.kycStatus !== 'NOT_SUBMITTED') {
    throw new BadRequestError(`Cannot submit KYC. Current status: ${venue.kycStatus}`)
  }

  // Check which required documents are missing
  const missingDocs = documentosObligatorios(venue.entityType).filter(field => !venue[field])
  if (missingDocs.length > 0) {
    throw new BadRequestError(`Missing required documents: ${missingDocs.join(', ')}`)
  }

  logger.info(`📋 Submitting KYC for review: ${venue.name} (${venueId})`)

  // Update venue status. Sólo si sigue como se leyó: dos envíos a la vez dejan uno (un asiento y un aviso al equipo).
  const updatedVenue = await prisma.venue
    .update({
      where: { id: venueId, kycStatus: venue.kycStatus },
      data: {
        kycStatus: 'PENDING_REVIEW',
        kycRejectionReason: null,
        kycRejectedDocuments: [],
        kycVerifiedBy: null,
      },
    })
    .catch(siYaCambio)

  logAction({
    staffId: quien.staffId,
    venueId,
    action: 'KYC_SUBMITTED',
    entity: 'Venue',
    entityId: venueId,
    ...(quien.porLiga && { data: { via: 'LIGA_DEL_CORREO' } }),
  })

  logger.info(`✅ KYC submitted for venue: ${venue.name}`)
  logger.info(`   Status changed: ${venue.kycStatus} → PENDING_REVIEW`)

  // Notify superadmins about the submission
  await notifySuperadminsNewKycSubmission(venueId, venue.name)

  return updatedVenue
}

/**
 * Resubmit KYC documents after rejection
 *
 * @param venueId - Venue ID
 * @param userId - User ID (must be venue owner)
 * @param files - Uploaded files from multer
 */
export async function resubmitKycDocuments(venueId: string, userId: string, files: Record<string, UploadedFile[]>, sesion?: SesionDeKyc) {
  try {
    exigirSesionDePersona(sesion) // hz:9ec1f8a5:D4
    // Get venue with staff assignments
    const venue = await prisma.venue.findUnique({
      where: { id: venueId },
      include: {
        staff: {
          where: {
            staffId: userId,
            role: 'OWNER',
            active: true,
            staff: { active: true }, // hz:0817eb11:D3: a deactivated person keeps their rows
          },
        },
      },
    })

    if (!venue) {
      throw new BadRequestError('Venue not found')
    }

    // Verify user is venue owner
    if (venue.staff.length === 0 && !(await esDuenoDeLaOrgEnSuSesion({ ...sesion, userId }, venue.organizationId))) {
      auditarAccesoNegado({ staffId: userId, venueId, entity: 'kyc', reason: 'RESUBMIT_NOT_OWNER' })
      throw new ForbiddenError('Solo el dueño de este negocio puede volver a enviar sus documentos')
    }

    // Verify venue KYC is in a status that allows document submission
    // NOT_SUBMITTED: First time submission
    // REJECTED: Resubmission after rejection
    if (venue.kycStatus !== 'REJECTED' && venue.kycStatus !== 'NOT_SUBMITTED') {
      throw new BadRequestError(`Cannot submit documents. Current KYC status: ${venue.kycStatus}`)
    }

    const isFirstSubmission = venue.kycStatus === 'NOT_SUBMITTED'

    logger.info(`🔄 ${isFirstSubmission ? 'Submitting' : 'Resubmitting'} KYC documents for venue: ${venue.name} (${venueId})`)

    // Get list of rejected documents (only relevant for resubmission)
    const rejectedDocs = venue.kycRejectedDocuments || []
    const uploadedDocKeys = Object.keys(files)

    // For resubmission (REJECTED status), validate:
    // 1. Only rejected documents are being uploaded
    // 2. All rejected documents are being resubmitted
    // For first submission (NOT_SUBMITTED), allow any documents
    if (!isFirstSubmission && rejectedDocs.length > 0) {
      // Check for documents that weren't rejected but are being uploaded
      const invalidDocs = uploadedDocKeys.filter(docKey => !rejectedDocs.includes(docKey))
      if (invalidDocs.length > 0) {
        throw new BadRequestError(
          `Cannot modify approved documents: ${invalidDocs.join(', ')}. Only these documents were rejected: ${rejectedDocs.join(', ')}`,
        )
      }

      // Check if all rejected documents are being resubmitted
      const missingDocs = rejectedDocs.filter(docKey => !uploadedDocKeys.includes(docKey))
      if (missingDocs.length > 0) {
        throw new BadRequestError(`Missing rejected documents: ${missingDocs.join(', ')}. You must resubmit all rejected documents.`)
      }

      logger.info(`✅ Validation passed: All rejected documents (${rejectedDocs.join(', ')}) are being resubmitted`)
    }

    // Upload files to Firebase Storage and collect URLs
    const documentUpdates: Record<string, string | null> = {}

    for (const [fieldName, fileArray] of Object.entries(files)) {
      if (!fileArray || fileArray.length === 0) continue

      const file = fileArray[0] // Take first file (maxCount: 1 in route)

      // Determine file extension
      const extension = file.originalname.split('.').pop()?.toLowerCase() || 'pdf'

      // Generate clean filename (e.g., 'INE.pdf', 'RFC.pdf')
      let cleanName: string
      switch (fieldName) {
        case 'taxDocumentUrl':
          cleanName = 'Constancia_Situacion_Fiscal'
          break
        case 'ineUrl':
          cleanName = 'INE'
          break
        case 'rfcDocumentUrl':
          cleanName = 'RFC'
          break
        case 'comprobanteDomicilioUrl':
          cleanName = 'Comprobante_Domicilio'
          break
        case 'caratulaBancariaUrl':
          cleanName = 'Caratula_Bancaria'
          break
        case 'actaDocumentUrl':
          cleanName = 'Acta_Constitutiva'
          break
        case 'poderLegalUrl':
          cleanName = 'Poder_Legal'
          break
        default:
          cleanName = fieldName
      }

      // Upload to Firebase Storage (path: {env}/venues/{slug}/kyc/{documentName}.{ext})
      const filePath = buildStoragePath(`venues/${venue.slug}/kyc/${cleanName}.${extension}`)
      const downloadUrl = await uploadFileToStorage(file.buffer, filePath, file.mimetype)

      // Map field name to Prisma field
      let prismaField: string
      switch (fieldName) {
        case 'ineUrl':
          prismaField = 'idDocumentUrl'
          break
        case 'taxDocumentUrl':
          prismaField = 'taxDocumentUrl'
          break
        case 'actaDocumentUrl':
          prismaField = 'actaDocumentUrl'
          break
        default:
          prismaField = fieldName
      }

      documentUpdates[prismaField] = downloadUrl
      logger.info(`  ✅ Uploaded ${cleanName}: ${downloadUrl}`)
    }

    // Update venue with new document URLs and reset KYC status
    const updatedVenue = await prisma.venue.update({
      where: { id: venueId },
      data: {
        ...documentUpdates,
        kycStatus: 'PENDING_REVIEW',
        kycRejectionReason: null, // Clear rejection reason
        kycRejectedDocuments: [], // Clear rejected documents list
        kycVerifiedBy: null, // Clear previous verifier
      },
    })

    logAction({
      staffId: userId,
      venueId,
      action: 'KYC_RESUBMITTED',
      entity: 'Venue',
      entityId: venueId,
    })

    logger.info(`✅ KYC documents ${isFirstSubmission ? 'submitted' : 'resubmitted'} for venue: ${venue.name}`)
    logger.info(`   Status changed: ${venue.kycStatus} → PENDING_REVIEW`)

    // Notify superadmins about the resubmission
    await notifySuperadminsNewKycSubmission(venueId, venue.name)

    return updatedVenue
  } catch (error) {
    logger.error(`Failed to resubmit KYC documents for venue ${venueId}:`, error)
    throw error
  }
}
