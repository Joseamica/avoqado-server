/**
 * Fiscal Onboarding Service
 *
 * Provisions a FiscalEmisor in facturapi (createOrganization → updateOrgLegal → store
 * providerOrgId + encrypted live key) and uploads its CSD (.cer/.key/password).
 *
 * Security: The CSD files and password are forwarded straight to facturapi and NEVER
 * persisted by us or written to any log. Only providerOrgId + the encrypted live key
 * are stored in the DB.
 *
 * DI pattern mirrors fiscalConfig.service.ts. callers may inject deps for unit testing;
 * production code uses defaultDeps() which builds an account-level provider from
 * FACTURAPI_USER_KEY (org provisioning + CSD upload are account-level operations).
 *
 * Tenant safety: emisor.venueId must equal the caller's expectedVenueId → throws
 * "not found" on mismatch so the controller returns 404 (no cross-tenant leak).
 *
 * @see docs/superpowers/plans/2026-06-03-facturacion-phase3-emisor-onboarding.md — spec §7.2
 */

import prisma from '../../utils/prismaClient'
import logger from '../../config/logger'
import { env } from '../../config/env'
import { X509Certificate } from 'crypto'
import { FacturapiProvider, ProviderHttpError } from './providers/facturapi.provider'
import { BadRequestError, ServiceUnavailableError } from '../../errors/AppError'
import { FiscalProvider } from './providers/fiscal-provider.interface'
import { encryptProviderKey } from './fiscalKey.service'
import { asegurarWebhookDelEmisor, defaultAsegurarWebhookDeps } from './facturapiWebhook.service'
import { fetchStorageObject } from '../storage.service'

// ─── DI interface ─────────────────────────────────────────────────────────────

export interface EmisorOnboardingDeps {
  /** Load a FiscalEmisor by id (full row — needs legal fields + providerOrgId + venueId). */
  findEmisor: (emisorId: string) => Promise<any | null>
  /**
   * Account-level provider (built from FACTURAPI_USER_KEY).
   * Only createOrganization, updateOrgLegal, uploadCsd and getOrganizationStatus are used here.
   */
  accountProvider: Pick<FiscalProvider, 'createOrganization' | 'updateOrgLegal' | 'uploadCsd' | 'getOrganizationStatus' | 'uploadLogo'>
  /** Persist changes to a FiscalEmisor row. */
  updateEmisor: (emisorId: string, data: Record<string, any>) => Promise<any>
  /** Encrypt a provider key before DB storage. Injected so tests can assert without real crypto. */
  encryptKey: (plaintext: string) => string
  /** URL del logo del venue (`Venue.logo`), o null si no ha subido uno. */
  findVenueLogo: (venueId: string) => Promise<string | null>
  /** Descarga bytes de una URL (el logo vive en Storage; el PAC quiere el archivo, no la liga). */
  fetchBytes: (url: string) => Promise<Buffer>
  /**
   * Da de alta el webhook de Facturapi de la organización (facturapiWebhook.service). Opcional para que las
   * pruebas que no lo tocan no tengan que simularlo; `defaultDeps` siempre lo trae.
   */
  asegurarWebhook?: (emisorId: string) => Promise<unknown>
}

// ─── Service functions ────────────────────────────────────────────────────────

/**
 * Provision a FiscalEmisor: create the facturapi organization, store the
 * providerOrgId + encrypted live key in our DB IMMEDIATELY, then set the org's
 * legal info. Persisting first makes the call resumable: a legal-info failure
 * can't orphan the org, and a retry (providerOrgId already set) skips the
 * create and only re-runs the legal update on the same org.
 *
 * After this call the emisor's csdStatus remains NONE — the CSD upload step
 * (uploadEmisorCsd) is what advances it to ACTIVE.
 *
 * @throws {Error} "Emisor {id} not found" when the emisor doesn't exist or belongs to
 *   a different venue (tenant guard → 404 at the controller layer).
 */
export async function provisionEmisor(
  params: { emisorId: string; expectedVenueId: string },
  deps: EmisorOnboardingDeps = defaultDeps(),
): Promise<any> {
  const emisor = await deps.findEmisor(params.emisorId)
  if (!emisor || emisor.venueId !== params.expectedVenueId) {
    throw new Error(`Emisor ${params.emisorId} not found`) // tenant guard → 404
  }

  let provisioned = emisor
  if (!emisor.providerOrgId) {
    // Create the org in facturapi using the account-level key.
    const org = await deps.accountProvider.createOrganization({
      legalName: emisor.legalName,
      email: 'facturacion@avoqado.io',
    })

    // Persist providerOrgId + ENCRYPTED live key BEFORE any further provider call:
    // if updateOrgLegal fails, the org id survives and the retry reuses the SAME
    // org instead of orphaning one per attempt (prod, 2026-09-01). The plaintext
    // liveKey is never stored.
    provisioned = await deps.updateEmisor(emisor.id, {
      providerOrgId: org.providerOrgId,
      providerKeyEnc: deps.encryptKey(org.liveKey),
      // csdStatus stays NONE — CSD upload is the next step
    })
  }

  // Set the org's legal information (required before it can issue CFDIs).
  await deps.accountProvider.updateOrgLegal({
    providerOrgId: provisioned.providerOrgId,
    legalName: emisor.legalName,
    taxSystem: emisor.regimenFiscal,
    zip: emisor.lugarExpedicion,
  })

  // El logo va en el mismo paso (es lo que imprime en el PDF de cada factura), pero un fallo del
  // logo NUNCA tumba el provisioning: el emisor queda listo y el logo se reintenta desde el botón.
  try {
    await syncEmisorLogo({ emisorId: emisor.id, expectedVenueId: params.expectedVenueId }, { ...deps, findEmisor: async () => provisioned })
  } catch (err: unknown) {
    logger.warn(`[fiscal] logo no sincronizado al provisionar emisor ${emisor.id}: ${err instanceof Error ? err.message : String(err)}`)
  }

  // El webhook avisa cuando el SAT resuelve una cancelación. Mismo criterio que el logo: un fallo NUNCA tumba
  // el provisioning — el barrido horario del job cubre, y el script de alta lo reintenta.
  if (deps.asegurarWebhook) {
    try {
      await deps.asegurarWebhook(emisor.id)
    } catch (err: unknown) {
      logger.warn(
        `[fiscal] webhook de Facturapi no dado de alta para el emisor ${emisor.id}: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  return provisioned
}

/**
 * Sube el logo del venue (`Venue.logo`) a la organización del PAC, que es lo que aparece en el PDF
 * de cada factura. Sin esto el PDF sale con el nombre en texto plano (Testarudo, 21-sep-2026).
 * Idempotente: subirlo dos veces sólo lo reemplaza.
 *
 * @throws {Error} "Emisor {id} not found" on tenant mismatch → 404.
 */
export async function syncEmisorLogo(
  params: { emisorId: string; expectedVenueId: string; timeoutMs?: number },
  deps: EmisorOnboardingDeps = defaultDeps(),
): Promise<{ synced: true } | { synced: false; reason: 'NO_LOGO' | 'NOT_PROVISIONED' }> {
  const emisor = await deps.findEmisor(params.emisorId)
  if (!emisor || emisor.venueId !== params.expectedVenueId) {
    throw new Error(`Emisor ${params.emisorId} not found`) // tenant guard → 404
  }
  if (!emisor.providerOrgId) return { synced: false, reason: 'NOT_PROVISIONED' }
  const logoUrl = await deps.findVenueLogo(emisor.venueId)
  if (!logoUrl) return { synced: false, reason: 'NO_LOGO' }
  const bytes = await deps.fetchBytes(logoUrl)
  // El SDK del PAC no acota la subida: sin esto, un socket colgado dejaba el provisioning esperando.
  await conTiempoLimite(
    deps.accountProvider.uploadLogo(emisor.providerOrgId, bytes),
    params.timeoutMs ?? 10_000,
    'la subida del logo al PAC',
  )
  return { synced: true }
}

function conTiempoLimite<T>(promise: Promise<T>, ms: number, que: string): Promise<T> {
  let timer: NodeJS.Timeout
  const limite = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Se agotó el tiempo de espera de ${que} (${ms} ms)`)), ms)
  })
  return Promise.race([promise, limite]).finally(() => clearTimeout(timer))
}

/**
 * Upload a CSD (.cer/.key/password) for an already-provisioned FiscalEmisor.
 *
 * The CSD files and password are sent straight to facturapi and NEVER written to
 * our DB or any log line. On success, csdStatus advances to ACTIVE and the expiry date
 * is stored.
 *
 * @throws {Error} "Emisor {id} not found" on tenant mismatch → 404.
 * @throws {Error} matching /provision/i when providerOrgId is null → 409 at controller.
 * @throws {BadRequestError} el CSD es de otro RFC, o Facturapi lo rechazó (contraseña, pareja, e.firma, vencido…) → 400.
 * @throws {ServiceUnavailableError} Facturapi no contestó o falló de su lado (o con nuestra llave) → 503.
 */
export async function uploadEmisorCsd(
  params: {
    emisorId: string
    cerBase64: string
    keyBase64: string
    csdPassword: string
    expectedVenueId: string
  },
  deps: EmisorOnboardingDeps = defaultDeps(),
): Promise<any> {
  const emisor = await deps.findEmisor(params.emisorId)
  if (!emisor || emisor.venueId !== params.expectedVenueId) {
    throw new Error(`Emisor ${params.emisorId} not found`) // tenant guard → 404
  }
  if (!emisor.providerOrgId) {
    throw new Error('El emisor debe provisionarse antes de subir el CSD') // matches /provision/i → 409
  }

  // Facturapi NO revisa que el CSD sea del RFC del emisor: en la primera subida toma el RFC del certificado. Lo frenamos aquí.
  const rfcDelCsd = rfcDelCertificado(params.cerBase64)
  const rfcDelEmisor = String(emisor.rfc ?? '')
    .trim()
    .toUpperCase()
  if (rfcDelCsd && rfcDelEmisor && rfcDelCsd !== rfcDelEmisor) {
    throw new BadRequestError(
      `Ese CSD es del RFC ${rfcDelCsd}, pero este emisor tiene el RFC ${rfcDelEmisor}. Sube el CSD de ${rfcDelEmisor} o corrige el RFC del emisor.`,
      'csd_rfc_distinto_al_emisor',
    )
  }

  // CSD bytes + password flow straight to facturapi — NEVER persisted or logged by us.
  const result = await deps.accountProvider
    .uploadCsd({
      providerOrgId: emisor.providerOrgId,
      cerBase64: params.cerBase64,
      keyBase64: params.keyBase64,
      csdPassword: params.csdPassword,
    })
    .catch(err => {
      throw explicarRechazoDelCsd(err, params.emisorId)
    })

  // Store only the status + expiry (no CSD material).
  return deps.updateEmisor(emisor.id, {
    csdStatus: 'ACTIVE',
    csdExpiresAt: result.csdExpiresAt,
    csdLastCheckedAt: new Date(),
    // hz:9d7aece9:D3: con el PRIMER sello empieza a poder timbrar: lo que cerró antes lo facturó alguien más. Igual si la global se prendió con el
    // sello ya vencido (Codex código r2 #4). En una renovación normal no se toca: ahí sí toca recuperar lo que se quedó sin timbrar.
    ...(emisor.csdStatus === 'NONE' || prendioLaGlobalSinSello(emisor) ? { globalDesde: new Date() } : {}),
  })
}

const prendioLaGlobalSinSello = (e: { csdExpiresAt?: Date | null; globalDesde?: Date | null }): boolean =>
  !!e.csdExpiresAt && !!e.globalDesde && e.csdExpiresAt <= e.globalDesde

// hz:b0c28cec:D1 — qué le decimos al dueño por cada rechazo de Facturapi al subir el CSD. Se decide por el `code` estable
// (docs.facturapi.io → Errores, `OrganizationSettingsErrorCode`), nunca por el texto, que Facturapi puede cambiar.
const FALTA_UN_ARCHIVO = 'Falta el .cer o el .key. Sube los dos archivos de tu CSD (sello digital).'
const ARCHIVOS_ILEGIBLES =
  'No pudimos leer el .cer o el .key: están dañados o no son de un CSD. Bájalos otra vez del SAT y vuelve a subirlos.'
const RECHAZOS_DEL_CSD: Record<string, string> = {
  private_key_password_incorrect:
    'La contraseña no abre ese archivo .key. Usa la contraseña de tu CSD (sello digital), no la de tu e.firma.',
  private_key_certificate_mismatch: 'El .cer y el .key no son del mismo certificado. Sube los dos archivos del mismo CSD (sello digital).',
  csd_required: 'Ese certificado es tu e.firma, no tu CSD (sello digital). Sube el CSD; la e.firma sólo se usa para la Carta Manifiesto.',
  certificate_expired: 'Ese CSD ya venció. Solicita uno nuevo en el SAT y súbelo aquí.',
  certificate_not_yet_valid: 'Ese CSD todavía no está vigente: su fecha de inicio aún no llega. Intenta de nuevo más tarde.',
  certificate_previous_rfc_mismatch: 'Ese CSD es de otro RFC que el certificado que ya tenía este emisor. Sube el CSD del mismo RFC.',
  certificate_files_invalid: ARCHIVOS_ILEGIBLES,
  certificate_invalid: ARCHIVOS_ILEGIBLES,
  certificate_files_required: FALTA_UN_ARCHIVO,
  certificate_file_required: FALTA_UN_ARCHIVO,
  private_key_file_required: FALTA_UN_ARCHIVO,
}
// 4xx que no son culpa del dueño: nuestra llave (401/403), la organización (404), tiempo (408) o el límite de Facturapi (429).
const CUATROCIENTOS_NUESTROS = new Set([401, 403, 404, 408, 429])

function explicarRechazoDelCsd(err: unknown, emisorId: string): Error {
  if (err instanceof ProviderHttpError && err.status >= 400 && err.status < 500 && !CUATROCIENTOS_NUESTROS.has(err.status)) {
    const code = err.code ?? 'csd_rechazado'
    return new BadRequestError(RECHAZOS_DEL_CSD[code] ?? err.message, code)
  }
  // Sólo el status, el code y el texto del PAC: nunca los archivos ni la contraseña.
  const causa =
    err instanceof ProviderHttpError ? `HTTP ${err.status} ${err.code ?? ''} ${err.message}` : String((err as Error)?.message ?? err)
  logger.error(`[fiscalOnboarding] uploadEmisorCsd: Facturapi no contestó bien para el emisor ${emisorId}: ${causa}`)
  return new ServiceUnavailableError(
    'No pudimos conectar con el servicio de facturación. Tus archivos no se guardaron; intenta de nuevo en unos minutos.',
    'csd_servicio_no_disponible',
  )
}

/** RFC del titular del .cer (SAT lo pone en `x500UniqueIdentifier`, «RFC / RFC del representante»). Null si no se puede leer. */
function rfcDelCertificado(cerBase64: string): string | null {
  try {
    const sujeto = new X509Certificate(Buffer.from(cerBase64, 'base64')).subject
    const valor = /^x500UniqueIdentifier=(.*)$/m.exec(sujeto)?.[1]
    return valor?.split('/')[0].trim().toUpperCase() || null
  } catch {
    return null // no se pudo leer: decide Facturapi
  }
}

/**
 * Estado del onboarding del emisor en el PAC — qué pasos le faltan para poder
 * timbrar en Live (hoy el que importa: la Carta Manifiesto).
 *
 * Un emisor sin provisionar responde `provisioned: false` sin tocar la red:
 * antes de conectar no hay organización que consultar.
 *
 * @throws {Error} "Emisor {id} not found" on tenant mismatch → 404.
 */
export async function getEmisorProviderStatus(
  params: { emisorId: string; expectedVenueId: string },
  deps: EmisorOnboardingDeps = defaultDeps(),
): Promise<{ provisioned: boolean; isProductionReady: boolean; pendingSteps: string[] }> {
  const emisor = await deps.findEmisor(params.emisorId)
  if (!emisor || emisor.venueId !== params.expectedVenueId) {
    throw new Error(`Emisor ${params.emisorId} not found`) // tenant guard → 404
  }
  if (!emisor.providerOrgId) {
    return { provisioned: false, isProductionReady: false, pendingSteps: [] }
  }
  const status = await deps.accountProvider.getOrganizationStatus(emisor.providerOrgId)
  return { provisioned: true, ...status }
}

// ─── Default deps (production) ────────────────────────────────────────────────

function defaultDeps(): EmisorOnboardingDeps {
  // Org provisioning + CSD upload are ACCOUNT-level operations → use the account User Key.
  // FacturapiProvider throws clearly if FACTURAPI_USER_KEY is empty (constructor guard).
  const accountProvider = new FacturapiProvider(env.FACTURAPI_USER_KEY ?? '')
  return {
    findEmisor: id => prisma.fiscalEmisor.findUnique({ where: { id } }),
    accountProvider,
    updateEmisor: (id, data) => prisma.fiscalEmisor.update({ where: { id }, data }),
    encryptKey: encryptProviderKey,
    findVenueLogo: async venueId => (await prisma.venue.findUnique({ where: { id: venueId }, select: { logo: true } }))?.logo ?? null,
    // Sólo desde nuestro Storage, imagen, ≤ 5 MB, 10 s: `Venue.logo` es editable por el cliente.
    fetchBytes: url => fetchStorageObject(url, { maxBytes: 5 * 1024 * 1024, timeoutMs: 10_000, contentTypePrefix: 'image/' }),
    asegurarWebhook: emisorId => asegurarWebhookDelEmisor(emisorId, defaultAsegurarWebhookDeps()),
  }
}
