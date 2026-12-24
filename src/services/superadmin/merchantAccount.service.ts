import prisma from '../../utils/prismaClient'
import {
  exigirConfirmacionDePosiciones,
  tomarCandado,
  type CambioDePosicion,
  type ConfirmacionDePosiciones,
} from '@/services/shared/candadoDePosiciones'
import { isNumericMerchantId } from '../../lib/angelpayValidators'
import { angelPayIdentityConflict, lockAngelPayVenue } from '../../lib/angelpayIdentity'
import logger from '../../config/logger'
import { BadRequestError, ConflictError, NotFoundError, ValidationError } from '../../errors/AppError'
import crypto from 'crypto'
import type { Prisma } from '@prisma/client'
import socketManager from '../../communication/sockets'
import { lookupRatesByBusinessName, lookupRatesByVenueType, type MCCLookupResult } from '../pricing/blumon-mcc-lookup.service'
import {
  assertAngelPayLoginsInVenue,
  assertMerchantTerminalCompatible,
  assertNuevaLlaveEnLosNegociosDelComercio,
  assertVenueHasCompatibleTerminal,
  PROVIDER_DEVICE_COMPATIBILITY,
} from '../../lib/providerDeviceCompatibility'
import { credencialesDeBlumon } from './credencialesDeBlumon'
import { getBalanceForMerchant } from '../financial-connections/financialConnection.service'
import { logAction, type LogActionParams } from '../dashboard/activity-log.service'
import { ACTIVATABLE_TERMINAL_TYPES } from '../device-capabilities.service'

/**
 * MerchantAccount Service
 *
 * Manages merchant accounts for payment providers.
 * Each merchant account represents a specific set of credentials
 * for processing payments with a provider (Menta, Clip, etc.)
 *
 * SECURITY:
 * - Credentials are encrypted before storage
 * - Decryption only happens when needed (e.g., for payment processing)
 */

// Encryption utilities
const ENCRYPTION_KEY_RAW = process.env.MERCHANT_CREDENTIALS_ENCRYPTION_KEY || 'default-key-change-in-production-use-env-var'
// Derive a 32-byte key using SHA-256 (always produces 32 bytes)
const ENCRYPTION_KEY = crypto.createHash('sha256').update(ENCRYPTION_KEY_RAW).digest()
const ALGORITHM = 'aes-256-cbc'

/**
 * Encrypt credentials object
 * @param credentials Plain credentials object
 * @returns Encrypted credentials object with iv
 */
export function encryptCredentials(credentials: any): any {
  try {
    const iv = crypto.randomBytes(16)
    const cipher = crypto.createCipheriv(ALGORITHM, ENCRYPTION_KEY, iv)

    let encrypted = cipher.update(JSON.stringify(credentials), 'utf8', 'hex')
    encrypted += cipher.final('hex')

    return {
      encrypted,
      iv: iv.toString('hex'),
    }
  } catch (error) {
    logger.error('Failed to encrypt credentials', { error })
    throw new Error('Credential encryption failed')
  }
}

/**
 * Decrypt credentials object
 * @param encryptedData Encrypted credentials with iv
 * @returns Plain credentials object
 */
export function decryptCredentials(encryptedData: any): any {
  try {
    if (!encryptedData || !encryptedData.encrypted || !encryptedData.iv) {
      throw new Error('Invalid encrypted data format')
    }

    const decipher = crypto.createDecipheriv(ALGORITHM, ENCRYPTION_KEY, Buffer.from(encryptedData.iv, 'hex'))

    let decrypted = decipher.update(encryptedData.encrypted, 'hex', 'utf8')
    decrypted += decipher.final('utf8')

    return JSON.parse(decrypted)
  } catch (error) {
    logger.error('Failed to decrypt credentials', { error })
    throw new Error('Credential decryption failed')
  }
}

/**
 * Notify terminals when merchant configuration changes
 * Part of the 3-layer cache invalidation strategy (Layer 1: PUSH)
 *
 * Pattern inspired by Toast/Square: Backend is SOURCE OF TRUTH, push notifications for critical changes.
 *
 * @param merchantId The ID of the merchant that changed
 * @param merchantName The display name of the merchant
 * @param changeType The type of change that occurred
 * @param urgent Whether the terminal should refresh immediately (true for DELETED, false otherwise)
 */
export async function notifyAffectedTerminals(
  merchantId: string,
  merchantName: string,
  changeType: 'MERCHANT_ADDED' | 'MERCHANT_UPDATED' | 'MERCHANT_DELETED',
  urgent: boolean = false,
): Promise<void> {
  try {
    // Find all terminals that have this merchant assigned
    const affectedTerminals = await prisma.terminal.findMany({
      where: {
        assignedMerchantIds: {
          has: merchantId,
        },
      },
      select: {
        id: true,
        serialNumber: true,
        name: true,
        venueId: true,
      },
    })

    if (affectedTerminals.length === 0) {
      logger.debug('No terminals affected by merchant change', {
        merchantId,
        changeType,
      })
      return
    }

    const broadcastingService = socketManager.getBroadcastingService()
    if (!broadcastingService) {
      logger.warn('Broadcasting service not available, cannot notify terminals of merchant change', {
        merchantId,
        changeType,
        affectedTerminalCount: affectedTerminals.length,
      })
      return
    }

    // Generate a config version (timestamp-based)
    const configVersion = Date.now()

    // Group terminals by venue and broadcast once per venue
    const venueTerminals = affectedTerminals.reduce(
      (acc, terminal) => {
        if (!acc[terminal.venueId]) {
          acc[terminal.venueId] = []
        }
        acc[terminal.venueId].push(terminal)
        return acc
      },
      {} as Record<string, typeof affectedTerminals>,
    )

    // Broadcast to each affected venue
    for (const [venueId, terminals] of Object.entries(venueTerminals)) {
      for (const terminal of terminals) {
        broadcastingService.broadcastTerminalConfigChanged(venueId, {
          terminalId: terminal.id,
          terminalSerialNumber: terminal.serialNumber || terminal.id,
          changeType,
          merchantId,
          merchantName,
          configVersion,
          urgent,
          reason: `Merchant "${merchantName}" was ${changeType.toLowerCase().replace('merchant_', '')}`,
        })
      }
    }

    logger.info('🔔 Terminal config change notifications sent', {
      merchantId,
      merchantName,
      changeType,
      urgent,
      affectedTerminalCount: affectedTerminals.length,
      affectedVenueCount: Object.keys(venueTerminals).length,
      configVersion,
    })
  } catch (error) {
    // Don't throw - this is a best-effort notification
    // The 3-layer architecture ensures terminals will eventually sync via heartbeat or backend validation
    logger.error('Failed to notify terminals of merchant change (non-blocking)', {
      merchantId,
      changeType,
      error: error instanceof Error ? error.message : 'Unknown error',
    })
  }
}

interface CreateMerchantAccountData {
  providerId: string
  externalMerchantId: string
  alias?: string
  displayName?: string
  active?: boolean
  displayOrder?: number
  // 🆕 Optional venue scope (Task 10) — when supplied, gates creation on
  // provider↔device compatibility (`assertVenueHasCompatibleTerminal`) and
  // unlocks the AngelPay-specific branch which requires an ACTIVE
  // `AngelPayUserAccount` for that venue. Existing callers (Blumon flows)
  // that omit this field keep the legacy behavior.
  venueId?: string
  // Credentials are optional for Blumon pending accounts (will be fetched via OAuth later)
  credentials?: {
    merchantId?: string // Optional - not all providers use this
    apiKey?: string // Optional - not all providers use this
    customerId?: string
    [key: string]: any // Allow provider-specific fields (OAuth tokens, DUKPT keys, etc.)
  }
  providerConfig?: any
  // Blumon-specific fields (optional for other providers)
  blumonSerialNumber?: string
  blumonPosId?: string
  blumonEnvironment?: string
  blumonMerchantId?: string
  // Bank account fields (optional)
  clabeNumber?: string | null
  bankName?: string | null
  accountHolder?: string | null
}

interface UpdateMerchantAccountData {
  providerId?: string
  externalMerchantId?: string
  alias?: string
  displayName?: string
  active?: boolean
  displayOrder?: number
  credentials?: {
    merchantId?: string
    apiKey?: string
    customerId?: string
    [key: string]: any
  }
  providerConfig?: any
  // Blumon-specific columns. Editable post-alta so ops can fix a wrong serial /
  // posId / environment without a DB console. `null` clears the column,
  // `undefined` leaves it untouched (same discrimination as the bank fields).
  blumonSerialNumber?: string | null
  blumonPosId?: string | null
  blumonEnvironment?: string | null
  blumonMerchantId?: string | null
  // AngelPay display caches (source of truth stays AngelPay's backend).
  angelpayAffiliation?: string | null
  angelpayMerchantName?: string | null
  // Bank account fields
  clabeNumber?: string | null
  bankName?: string | null
  accountHolder?: string | null
  /**
   * Legacy callers may resend this field; AngelPay only accepts its existing value.
   * undefined leaves the relation unchanged.
   */
  angelpayUserAccountId?: string | null
}

/**
 * Resolve the terminals that EFFECTIVELY serve each merchant account, mirroring
 * the TPV routing model in `terminal.tpv.controller.ts`: a terminal serves a
 * merchant when it either
 *   (a) lists the merchant explicitly in `assignedMerchantIds`, OR
 *   (b) is a payment terminal (TPV_*) with an EMPTY `assignedMerchantIds` AND the merchant
 *       occupies one of that terminal's venue's VenuePaymentConfig slots (inheritance fallback).
 *
 * Counting only (a) — the old behavior — reported "0 terminals" for merchants
 * routed the normal way (slotted into a venue whose terminals are unrestricted),
 * even though those terminals DO process the merchant. The superadmin detail
 * page + readiness chip read this, so they showed a false "0 / red".
 *
 * @param merchantVenueIds map of merchantAccountId → venueIds where it is slotted
 * @returns map of merchantAccountId → [{ id, serialNumber }] (deduped per merchant)
 */
export async function resolveEffectiveTerminals(
  merchantVenueIds: Map<string, string[]>,
): Promise<Record<string, Array<{ id: string; serialNumber: string; inherited: boolean }>>> {
  const merchantIds = [...merchantVenueIds.keys()]
  if (merchantIds.length === 0) return {}

  const allVenueIds = [...new Set([...merchantVenueIds.values()].flat())]

  // Inverse index: venueId → merchants slotted there (for the inheritance branch).
  const merchantsByVenue: Record<string, string[]> = {}
  for (const [mid, venueIds] of merchantVenueIds) {
    for (const vid of venueIds) {
      ;(merchantsByVenue[vid] ??= []).push(mid)
    }
  }

  const terminals = await prisma.terminal.findMany({
    where: {
      OR: [
        // (a) explicit — any terminal that lists one of these merchants
        { assignedMerchantIds: { hasSome: merchantIds } },
        // (b) inherited — unrestricted PAYMENT terminals in a venue where a merchant is slotted. Los POS
        // auto-registrados (celulares/tablets con la app POS) no cobran con tarjeta: no heredan el comercio.
        ...(allVenueIds.length > 0
          ? [{ venueId: { in: allVenueIds }, assignedMerchantIds: { isEmpty: true }, type: { in: [...ACTIVATABLE_TERMINAL_TYPES] } }]
          : []),
      ],
    },
    select: { id: true, serialNumber: true, venueId: true, assignedMerchantIds: true },
  })

  const result: Record<string, Array<{ id: string; serialNumber: string; inherited: boolean }>> = {}
  const seen: Record<string, Set<string>> = {} // merchantId → terminalId (dedup)
  const attribute = (mid: string, t: { id: string; serialNumber: string | null }, inherited: boolean) => {
    if (!merchantVenueIds.has(mid)) return
    if (!seen[mid]) seen[mid] = new Set()
    if (seen[mid].has(t.id)) return
    seen[mid].add(t.id)
    ;(result[mid] ??= []).push({ id: t.id, serialNumber: t.serialNumber || '', inherited })
  }

  for (const t of terminals) {
    if (t.assignedMerchantIds.length > 0) {
      // explicit: attribute to each listed merchant we were asked about
      for (const mid of t.assignedMerchantIds) attribute(mid, t, false)
    } else {
      // inherited: attribute to every merchant slotted in this terminal's venue
      for (const mid of merchantsByVenue[t.venueId] ?? []) attribute(mid, t, true)
    }
  }
  return result
}

/**
 * Get all merchant accounts with optional filters
 * @param filters Optional filters for provider, active status
 * @returns List of merchant accounts (credentials NOT decrypted)
 */
export async function getMerchantAccounts(filters?: { providerId?: string; active?: boolean }) {
  const where: any = {}

  if (filters?.providerId) {
    where.providerId = filters.providerId
  }

  if (filters?.active !== undefined) {
    where.active = filters.active
  }

  const accounts = await prisma.merchantAccount.findMany({
    where,
    include: {
      provider: {
        select: {
          id: true,
          code: true,
          name: true,
          type: true,
        },
      },
      // Multi-account AngelPay: expose the linked AngelPayUserAccount email
      // so the dashboard's edit-merchant dialog can show "Cuenta vinculada:
      // contacto@avoqado.io" instead of the raw FK id. Only AngelPay
      // merchants have this populated; other providers ignore it.
      angelpayUserAccount: {
        select: { id: true, email: true, status: true, environment: true, venueId: true },
      },
      venueConfigsPrimary: {
        select: { venue: { select: { id: true, name: true, slug: true } } },
      },
      venueConfigsSecondary: {
        select: { venue: { select: { id: true, name: true, slug: true } } },
      },
      venueConfigsTertiary: {
        select: { venue: { select: { id: true, name: true, slug: true } } },
      },
      _count: {
        select: {
          costStructures: true,
          venueConfigsPrimary: true,
          venueConfigsSecondary: true,
          venueConfigsTertiary: true,
        },
      },
    },
    orderBy: [{ displayOrder: 'asc' }, { createdAt: 'desc' }],
  })

  // Resolve terminals that EFFECTIVELY serve each merchant (explicit assignment
  // ∪ venue-slot inheritance) — see resolveEffectiveTerminals. assignedMerchantIds
  // is a String[] (not a relation), and counting only explicit assignments
  // reported "0 terminals" for normally-routed merchants.
  const merchantVenueIds = new Map<string, string[]>()
  for (const account of accounts) {
    const vids = new Set<string>()
    for (const vc of [...account.venueConfigsPrimary, ...account.venueConfigsSecondary, ...account.venueConfigsTertiary]) {
      vids.add(vc.venue.id)
    }
    merchantVenueIds.set(account.id, [...vids])
  }
  const terminalsByMerchant = await resolveEffectiveTerminals(merchantVenueIds)

  // Remove encrypted credentials from response for security
  // Include venue names and terminal serials for the table UI
  const sanitizedAccounts = accounts.map(account => {
    // Deduplicate venues across primary/secondary/tertiary configs
    const venueMap = new Map<string, { id: string; name: string; slug: string }>()
    for (const vc of [...account.venueConfigsPrimary, ...account.venueConfigsSecondary, ...account.venueConfigsTertiary]) {
      venueMap.set(vc.venue.id, vc.venue)
    }

    const terminals = terminalsByMerchant[account.id] || []

    return {
      ...account,
      credentialsEncrypted: undefined, // Don't expose encrypted data
      angelpayWebhookSecret: undefined, // la clave de firma del aviso nunca sale; el json replacer de app.ts es la segunda capa
      venueConfigsPrimary: undefined,
      venueConfigsSecondary: undefined,
      venueConfigsTertiary: undefined,
      hasCredentials: !!(account.credentialsEncrypted as any)?.encrypted,
      // D11: tiene canal por el que AngelPay le avisa. No dice que los avisos lleguen: eso es `angelpayWebhookLastReceivedAt`.
      angelpayWebhookRegistered: !!account.angelpayWebhookSecret,
      venues: Array.from(venueMap.values()),
      terminals: terminals.map(t => ({ id: t.id, serialNumber: t.serialNumber })),
      _count: {
        costStructures: account._count.costStructures,
        venueConfigs: account._count.venueConfigsPrimary + account._count.venueConfigsSecondary + account._count.venueConfigsTertiary,
        terminals: terminals.length,
      },
    }
  })

  logger.info('Retrieved merchant accounts', {
    count: accounts.length,
    filters,
  })

  return sanitizedAccounts
}

/**
 * Get a single merchant account by ID
 * @param id Merchant account ID
 * @param includeCredentials Whether to decrypt and include credentials (default: false)
 * @returns Merchant account
 */
export async function getMerchantAccount(id: string, includeCredentials: boolean = false) {
  const account = await prisma.merchantAccount.findUnique({
    where: { id },
    include: {
      provider: true,
      // Espeja el include de `getMerchantAccounts` (lista): sin esto el DETALLE
      // omitía la cuenta AngelPay vinculada, así que el editor del merchant no
      // podía mostrar de qué login (correo) cuelga. Nunca trae el PIN — ése
      // sólo sale por su endpoint dedicado, que además deja rastro.
      angelpayUserAccount: {
        select: { id: true, email: true, status: true, environment: true, venueId: true },
      },
      costStructures: {
        where: { active: true },
        orderBy: { effectiveFrom: 'desc' },
        take: 5,
      },
      // Venue relations — the dashboard's edit panel (MerchantSetupPanel)
      // needs venues[0].id to hydrate Venue/Slot/Pricing cards. Without
      // these joins the singular endpoint silently omits the venues array,
      // forcing the client to fall back to the list endpoint (which IS
      // expensive on large datasets). Mirror the list endpoint's pattern.
      venueConfigsPrimary: {
        select: { venue: { select: { id: true, name: true, slug: true } } },
      },
      venueConfigsSecondary: {
        select: { venue: { select: { id: true, name: true, slug: true } } },
      },
      venueConfigsTertiary: {
        select: { venue: { select: { id: true, name: true, slug: true } } },
      },
      _count: {
        select: {
          costStructures: true,
          venueConfigsPrimary: true,
          venueConfigsSecondary: true,
          venueConfigsTertiary: true,
        },
      },
    },
  })

  if (!account) {
    throw new NotFoundError(`Merchant account ${id} not found`)
  }

  let decryptedCredentials = null
  if (includeCredentials && account.credentialsEncrypted) {
    try {
      decryptedCredentials = decryptCredentials(account.credentialsEncrypted)
    } catch (error) {
      logger.error('Failed to decrypt merchant credentials', { accountId: id, error })
    }
  }

  logger.info('Retrieved merchant account', {
    accountId: id,
    providerId: account.providerId,
    includeCredentials,
  })

  // Deduplicate venues across primary/secondary/tertiary configs — a merchant
  // may occupy the same venue in multiple slots (rare but possible). Same
  // logic as the list endpoint.
  const venueMap = new Map<string, { id: string; name: string; slug: string }>()
  for (const vc of [...account.venueConfigsPrimary, ...account.venueConfigsSecondary, ...account.venueConfigsTertiary]) {
    venueMap.set(vc.venue.id, vc.venue)
  }

  // Compute total venue configs count
  const venueConfigsCount = account._count.venueConfigsPrimary + account._count.venueConfigsSecondary + account._count.venueConfigsTertiary

  // Terminals that EFFECTIVELY serve this merchant — explicit assignment ∪
  // venue-slot inheritance (see resolveEffectiveTerminals). Mirrors the TPV
  // routing model; counting only explicit assignments reported "0 terminals"
  // for merchants routed the normal way (venue slot + unrestricted terminals).
  const effectiveTerminals = await resolveEffectiveTerminals(new Map([[id, [...venueMap.keys()]]]))
  const assignedTerminals = effectiveTerminals[id] ?? []

  return {
    ...account,
    venueConfigsPrimary: undefined,
    venueConfigsSecondary: undefined,
    venueConfigsTertiary: undefined,
    venues: Array.from(venueMap.values()),
    terminals: assignedTerminals.map(t => ({ id: t.id, serialNumber: t.serialNumber, inherited: t.inherited })),
    _count: {
      costStructures: account._count.costStructures,
      venueConfigs: venueConfigsCount,
      terminals: assignedTerminals.length,
    },
    credentialsEncrypted: undefined, // Don't expose encrypted data
    angelpayWebhookSecret: undefined, // la clave de firma del aviso nunca sale; el json replacer de app.ts es la segunda capa
    credentials: decryptedCredentials, // Only if requested
    hasCredentials: !!(account.credentialsEncrypted as any)?.encrypted,
    // D11: mismo campo que la lista.
    angelpayWebhookRegistered: !!account.angelpayWebhookSecret,
  }
}

/**
 * Get the live balance for a merchant account's sucursal, from whichever
 * FinancialConnection it has linked (via `financialAccountId`, wired up
 * through `selectAccount`). Delegates entirely to the financial-connections
 * domain service.
 */
export async function getBalance(id: string) {
  return getBalanceForMerchant(id)
}

/**
 * Create a new merchant account
 * @param data Merchant account creation data
 * @returns Created merchant account
 */
export async function createMerchantAccount(data: CreateMerchantAccountData) {
  // Validate provider exists
  const provider = await prisma.paymentProvider.findUnique({
    where: { id: data.providerId },
  })

  if (!provider) {
    throw new NotFoundError(`Payment provider ${data.providerId} not found`)
  }

  // 🆕 Task 10: device-compatibility gate (covers ANGELPAY + BLUMON).
  // Only runs when a venue is in scope. Unconstrained providers (STRIPE, etc.)
  // are a no-op inside the helper. Throws IncompatibleDeviceError (HTTP 409).
  if (data.venueId) {
    await assertVenueHasCompatibleTerminal(data.venueId, provider.code)
  }

  const create = async (tx: Prisma.TransactionClient) => {
    let angelpayUserAccountId: string | undefined
    // 🆕 Task 10: AngelPay-specific branch.
    // AngelPay credentials live on AngelPayUserAccount (per-venue email+PIN), so
    // the MerchantAccount row stores only a placeholder. We additionally require:
    //   1. externalMerchantId is a numeric string (AngelPay MerchantOption.id is Int)
    //   2. An ACTIVE AngelPayUserAccount on the venue
    if (provider.code === 'ANGELPAY') {
      if (!data.venueId) {
        throw new ValidationError('AngelPay merchant accounts require a venueId')
      }
      if (!isNumericMerchantId(data.externalMerchantId)) {
        throw new ValidationError('El ID del comercio debe contener sólo dígitos y estar entre 1 y 2147483647')
      }
      // Multi-account per venue (2026-05-18): venueId alone is no longer unique.
      // Require at least ONE active account on the venue; the dashboard form has
      // a per-account "Reservar slot"/discovery UX that links the eventual
      // MerchantAccount to the right AngelPay login via `angelpayUserAccountId`.
      await lockAngelPayVenue(tx, data.venueId)
      const angelpayAccount = await tx.angelPayUserAccount.findFirst({
        where: { venueId: data.venueId, status: 'ACTIVE' },
        orderBy: { createdAt: 'asc' },
      })
      if (!angelpayAccount) {
        throw new ValidationError(
          `Venue has no ACTIVE AngelPay user account; cannot create merchant accounts until at least one account is ACTIVE`,
        )
      }
      // Auth lives on AngelPayUserAccount; force placeholder credentials so the
      // downstream encryption step writes the standard { encrypted, iv } blob.
      angelpayUserAccountId = angelpayAccount.id
      data.credentials = {}
    }

    // Determine if this is a Blumon "pending" account (no credentials but has serial number)
    const isBlumonPendingAccount = provider.code === 'BLUMON' && data.blumonSerialNumber && !data.credentials

    // Validate required credential fields (provider-specific)
    // Blumon pending accounts can skip credentials - they'll be fetched via OAuth later
    if (!isBlumonPendingAccount) {
      if (!data.credentials) {
        throw new BadRequestError('Credentials object is required')
      }

      // Schema-driven validation: if the provider declares
      // `configSchema.credentialFields`, validate the submitted credentials
      // against that schema. This makes provider integration data-driven —
      // adding a new provider only requires defining its schema, no service
      // changes.
      const credentialFields = (provider.configSchema as any)?.credentialFields as
        | Array<{ key: string; label?: string; required?: boolean; pattern?: string; minLength?: number; maxLength?: number }>
        | undefined

      if (Array.isArray(credentialFields) && credentialFields.length > 0) {
        const errors: string[] = []
        for (const field of credentialFields) {
          const value = data.credentials[field.key]
          const isEmpty = value === undefined || value === null || value === ''
          const label = field.label || field.key

          if (field.required && isEmpty) {
            errors.push(`${label} es obligatorio`)
            continue
          }
          if (isEmpty) continue

          const stringValue = String(value)
          if (field.minLength != null && stringValue.length < field.minLength) {
            errors.push(`${label} debe tener al menos ${field.minLength} caracteres`)
          }
          if (field.maxLength != null && stringValue.length > field.maxLength) {
            errors.push(`${label} no puede exceder ${field.maxLength} caracteres`)
          }
          if (field.pattern && !new RegExp(field.pattern).test(stringValue)) {
            errors.push(`${label} tiene un formato inválido`)
          }
        }
        if (errors.length > 0) {
          throw new BadRequestError(`Credenciales inválidas para ${provider.name}: ${errors.join('; ')}`)
        }
      } else if (provider.code !== 'BLUMON' && provider.code !== 'ANGELPAY') {
        // Legacy fallback for providers without a configSchema (Menta, Stripe, etc.)
        // — keep the historical merchantId + apiKey requirement.
        // AngelPay is special-cased even without a configSchema because its
        // credentials are email + PIN (simpleLogin), not merchantId + apiKey.
        if (!data.credentials.merchantId || !data.credentials.apiKey) {
          throw new BadRequestError('Credentials must include merchantId and apiKey')
        }
      }
    }

    // Check if account with same externalMerchantId already exists for this provider
    const existingAccount = await tx.merchantAccount.findFirst({
      where: {
        providerId: data.providerId,
        externalMerchantId: data.externalMerchantId,
        ...(provider.code === 'ANGELPAY' && { angelpayUserAccountId }),
      },
      include: { provider: true },
    })

    if (existingAccount) {
      throw new BadRequestError(
        `Ya existe una cuenta con el ID "${data.externalMerchantId}" para el procesador ${existingAccount.provider?.name || 'seleccionado'}. ` +
          `Usa un ID diferente o elimina la cuenta existente primero.`,
      )
    }

    // Check if account with same serial number already exists for this provider
    // This prevents the TPV payment bug where two merchants with same serial but different posIds
    // cause RSA data mismatch and NullPointerException during payment
    if (data.blumonSerialNumber) {
      const existingSerial = await tx.merchantAccount.findFirst({
        where: {
          providerId: data.providerId,
          blumonSerialNumber: data.blumonSerialNumber,
        },
        include: { provider: true },
      })

      if (existingSerial) {
        throw new BadRequestError(
          `Ya existe una cuenta con el número de serie "${data.blumonSerialNumber}" para el procesador ${existingSerial.provider?.name || 'seleccionado'}. ` +
            `Cada terminal solo puede tener una cuenta por procesador. Elimina la cuenta existente primero o usa un serial diferente.`,
        )
      }
    }

    // Encrypt credentials (or use empty placeholder for pending accounts)
    const encryptedCredentials = data.credentials ? encryptCredentials(data.credentials) : encryptCredentials({ pending: true })

    // Create merchant account
    const account = await tx.merchantAccount.create({
      data: {
        providerId: data.providerId,
        externalMerchantId: data.externalMerchantId,
        ...(angelpayUserAccountId && { angelpayUserAccountId }),
        alias: data.alias,
        displayName: data.displayName,
        active: data.active !== undefined ? data.active : true,
        displayOrder: data.displayOrder || 0,
        credentialsEncrypted: encryptedCredentials,
        providerConfig: data.providerConfig || null,
        // Blumon-specific fields
        blumonSerialNumber: data.blumonSerialNumber || null,
        blumonPosId: data.blumonPosId || null,
        blumonEnvironment: data.blumonEnvironment || null,
        blumonMerchantId: data.blumonMerchantId || null,
        // Bank account fields
        clabeNumber: data.clabeNumber || null,
        bankName: data.bankName || null,
        accountHolder: data.accountHolder || null,
      },
      include: {
        provider: true,
      },
    })

    logger.info('Merchant account created', {
      accountId: account.id,
      providerId: account.providerId,
      providerCode: provider.code,
      externalMerchantId: account.externalMerchantId,
      blumonSerialNumber: account.blumonSerialNumber,
      blumonPosId: account.blumonPosId,
      isBlumonPendingAccount,
    })

    return {
      ...account,
      credentialsEncrypted: undefined, // Don't expose encrypted data
      hasCredentials: !isBlumonPendingAccount, // Pending accounts don't have real credentials yet
      isPendingAffiliation: isBlumonPendingAccount,
    }
  }
  return provider.code === 'ANGELPAY' ? prisma.$transaction(create) : create(prisma)
}

/**
 * Update a merchant account
 * @param id Merchant account ID
 * @param data Update data
 * @returns Updated merchant account
 */
export async function updateMerchantAccount(
  id: string,
  data: UpdateMerchantAccountData,
  audit?: Pick<LogActionParams, 'staffId' | 'ipAddress' | 'userAgent'>,
) {
  // Check if account exists
  const existingAccount = await prisma.merchantAccount.findUnique({
    where: { id },
  })

  if (!existingAccount) {
    throw new NotFoundError(`Merchant account ${id} not found`)
  }

  const provider = await prisma.paymentProvider.findUnique({ where: { id: existingAccount.providerId } })
  if (data.providerId !== undefined && data.providerId !== existingAccount.providerId) {
    if (provider?.code === 'ANGELPAY') throw angelPayIdentityConflict()
    throw new ConflictError('Para usar otro procesador, crea una cuenta de comercio nueva.', 'MERCHANT_PROVIDER_IMMUTABLE')
  }
  if (provider?.code === 'ANGELPAY') {
    if (
      (data.externalMerchantId !== undefined && data.externalMerchantId !== existingAccount.externalMerchantId) ||
      (data.angelpayUserAccountId !== undefined && data.angelpayUserAccountId !== existingAccount.angelpayUserAccountId)
    ) {
      throw angelPayIdentityConflict()
    }
    if (data.active === true && !existingAccount.active && !isNumericMerchantId(existingAccount.externalMerchantId)) {
      throw new ValidationError('Esta cuenta aún no tiene un ID de comercio AngelPay válido. Da de alta la cuenta real antes de activarla.')
    }
  }

  const auditLogin =
    audit && existingAccount.angelpayUserAccountId
      ? await prisma.angelPayUserAccount.findUnique({ where: { id: existingAccount.angelpayUserAccountId }, select: { venueId: true } })
      : null

  // Handle credential updates
  let updatedCredentials = existingAccount.credentialsEncrypted
  if (data.credentials) {
    // Decrypt existing credentials
    const currentCredentials = decryptCredentials(existingAccount.credentialsEncrypted)

    // Merge with updates
    const mergedCredentials = {
      ...currentCredentials,
      ...data.credentials,
    }

    // Re-encrypt
    updatedCredentials = encryptCredentials(mergedCredentials)
  }

  const updateData: any = {}

  if (data.externalMerchantId) updateData.externalMerchantId = data.externalMerchantId
  if (data.alias !== undefined) updateData.alias = data.alias
  if (data.displayName !== undefined) updateData.displayName = data.displayName
  if (data.active !== undefined) updateData.active = data.active
  if (data.displayOrder !== undefined) updateData.displayOrder = data.displayOrder
  if (data.credentials) updateData.credentialsEncrypted = updatedCredentials
  if (data.providerConfig !== undefined) updateData.providerConfig = data.providerConfig
  // Provider-specific + bank columns: `undefined` = leave alone, `null` = clear.
  // Listing them explicitly (instead of a spread) keeps an unexpected body key
  // from ever reaching `prisma.update`.
  for (const key of [
    'blumonSerialNumber',
    'blumonPosId',
    'blumonEnvironment',
    'blumonMerchantId',
    'angelpayAffiliation',
    'angelpayMerchantName',
    'clabeNumber',
    'bankName',
    'accountHolder',
  ] as const) {
    if (data[key] !== undefined) updateData[key] = data[key]
  }
  // `angelpayUserAccountId` accepts null (detach) — discriminate explicitly
  // so an absent key doesn't accidentally clear the relation. The column has
  // `onDelete: SetNull` in Prisma so null is a valid assignment.
  if (data.angelpayUserAccountId !== undefined) {
    updateData.angelpayUserAccountId = data.angelpayUserAccountId
    if (data.angelpayUserAccountId) await assertNuevaLlaveEnLosNegociosDelComercio(id, data.angelpayUserAccountId)
  }

  // Changing `externalMerchantId` can collide with the composite unique
  // (providerId, externalMerchantId, angelpayUserAccountId). Prisma's P2002
  // would otherwise surface as an opaque 500; ops needs to read "ya existe".
  let account
  try {
    const write = async (tx: Prisma.TransactionClient) => {
      if (data.angelpayUserAccountId) {
        const login = await tx.angelPayUserAccount.findUnique({ where: { id: data.angelpayUserAccountId } })
        if (!login) throw new NotFoundError('Cuenta AngelPay no encontrada')
        await lockAngelPayVenue(tx, login.venueId)
        if (!(await tx.angelPayUserAccount.findUnique({ where: { id: login.id } })))
          throw new NotFoundError('Cuenta AngelPay no encontrada')
      }
      return tx.merchantAccount.update({ where: { id }, data: updateData, include: { provider: true } })
    }
    account = data.angelpayUserAccountId ? await prisma.$transaction(write) : await write(prisma)
  } catch (error: any) {
    if (error?.code === 'P2002') {
      throw new ConflictError(`Ya existe una cuenta de este proveedor con el ID de comercio "${data.externalMerchantId}"`)
    }
    throw error
  }

  const changedFields = Object.keys(updateData).filter(
    key => JSON.stringify(updateData[key]) !== JSON.stringify((existingAccount as any)[key]),
  )
  if (audit && changedFields.length > 0) {
    void logAction({
      ...audit,
      venueId: auditLogin?.venueId,
      action: 'MERCHANT_ACCOUNT_UPDATED',
      entity: 'MerchantAccount',
      entityId: id,
      data: { externalMerchantId: account.externalMerchantId, active: account.active, fields: changedFields },
    })
  }

  logger.info('Merchant account updated', {
    accountId: id,
    updates: Object.keys(data),
    credentialsUpdated: !!data.credentials,
  })

  // 🔔 Layer 1: Push notification to affected terminals via Socket.IO
  // Non-blocking - terminals will sync via heartbeat (Layer 2) if this fails
  notifyAffectedTerminals(
    id,
    account.displayName || account.alias || account.externalMerchantId,
    'MERCHANT_UPDATED',
    false, // Not urgent - terminal can refresh when convenient
  ).catch(err => {
    logger.error('Failed to notify terminals of merchant update (non-blocking)', { err })
  })

  return {
    ...account,
    credentialsEncrypted: undefined, // Don't expose encrypted data
    hasCredentials: true,
  }
}

/**
 * Toggle merchant account active status
 * @param id Merchant account ID
 * @returns Updated merchant account
 */
export async function toggleMerchantAccountStatus(id: string) {
  const account = await prisma.merchantAccount.findUnique({
    where: { id },
  })

  if (!account) {
    throw new NotFoundError(`Merchant account ${id} not found`)
  }

  const provider = await prisma.paymentProvider.findUnique({ where: { id: account.providerId } })
  if (!account.active && provider?.code === 'ANGELPAY' && !isNumericMerchantId(account.externalMerchantId)) {
    throw new ValidationError('Esta reserva aún no tiene un comercio AngelPay válido. Da de alta la cuenta real antes de activarla.')
  }

  const updated = await prisma.merchantAccount.update({
    where: { id },
    data: {
      active: !account.active,
    },
    include: {
      provider: true,
    },
  })

  logger.info('Merchant account status toggled', {
    accountId: id,
    newStatus: updated.active,
  })

  // 🔔 Layer 1: Push notification to affected terminals via Socket.IO
  // Status toggle is URGENT - merchant may have become inactive (can't accept payments)
  notifyAffectedTerminals(
    id,
    updated.displayName || updated.alias || updated.externalMerchantId,
    'MERCHANT_UPDATED',
    !updated.active, // Urgent if merchant was DEACTIVATED (can't accept payments anymore)
  ).catch(err => {
    logger.error('Failed to notify terminals of merchant status toggle (non-blocking)', { err })
  })

  return {
    ...updated,
    credentialsEncrypted: undefined,
    hasCredentials: true,
  }
}

/**
 * Delete a merchant account
 * Only allowed if no cost structures or venue configs reference it
 * @param id Merchant account ID
 */
export interface MerchantBlockers {
  displayName: string
  /** Historial — NO removible (sólo se puede desactivar la cuenta). */
  payments: number
  transactionCosts: number
  /** Removibles. */
  costStructures: { id: string }[]
  venueConfigs: { venueId: string; venueName: string; slot: 'PRIMARY' | 'SECONDARY' | 'TERTIARY' }[]
  terminals: { id: string; name: string; serialNumber: string | null }[]
  canDelete: boolean
}

/**
 * Lista qué impide BORRAR un merchant account. Mismo criterio que
 * `deleteMerchantAccount`. Read-only, aditivo — para el flujo de borrado guiado.
 */
export async function getMerchantAccountBlockers(id: string): Promise<MerchantBlockers> {
  const account = await prisma.merchantAccount.findUnique({
    where: { id },
    include: {
      provider: true,
      _count: { select: { payments: true, transactionCosts: true } },
      costStructures: { select: { id: true } },
    },
  })
  if (!account) {
    throw new NotFoundError(`Merchant account ${id} not found`)
  }

  const [venueConfigs, terminals] = await Promise.all([
    prisma.venuePaymentConfig.findMany({
      where: {
        OR: [{ primaryAccountId: id }, { secondaryAccountId: id }, { tertiaryAccountId: id }],
      },
      include: { venue: { select: { name: true } } },
    }),
    prisma.terminal.findMany({
      where: { assignedMerchantIds: { has: id } },
      select: { id: true, name: true, serialNumber: true },
    }),
  ])

  const vc = venueConfigs.map(c => ({
    venueId: c.venueId,
    venueName: c.venue?.name ?? '—',
    slot: (c.primaryAccountId === id ? 'PRIMARY' : c.secondaryAccountId === id ? 'SECONDARY' : 'TERTIARY') as
      | 'PRIMARY'
      | 'SECONDARY'
      | 'TERTIARY',
  }))

  const canDelete =
    account.provider.code !== 'ANGELPAY' &&
    account._count.payments === 0 &&
    account._count.transactionCosts === 0 &&
    account.costStructures.length === 0 &&
    vc.length === 0 &&
    terminals.length === 0

  return {
    displayName: account.displayName || account.alias || account.externalMerchantId,
    payments: account._count.payments,
    transactionCosts: account._count.transactionCosts,
    costStructures: account.costStructures.map(c => ({ id: c.id })),
    venueConfigs: vc,
    terminals,
    canDelete,
  }
}

export async function deleteMerchantAccount(id: string) {
  const account = await prisma.merchantAccount.findUnique({
    where: { id },
    include: {
      provider: true,
      _count: {
        select: {
          costStructures: true,
          payments: true,
          transactionCosts: true,
        },
      },
    },
  })

  if (!account) {
    throw new NotFoundError(`Merchant account ${id} not found`)
  }

  if (account.provider.code === 'ANGELPAY') {
    throw new ConflictError(
      'Esta cuenta AngelPay conserva sus cobros y avisos del banco. Desactívala en lugar de borrarla.',
      'ANGELPAY_ACCOUNT_PRESERVED',
    )
  }

  // Check if account has processed payments (CRITICAL - cannot delete historical data)
  if (account._count.payments > 0) {
    throw new BadRequestError(
      `Cannot delete merchant account "${account.displayName || account.externalMerchantId}" because it has ${account._count.payments} payment(s) processed. ` +
        `Historical payment data must be preserved for compliance. Deactivate the account instead.`,
    )
  }

  // Check if account has transaction costs
  if (account._count.transactionCosts > 0) {
    throw new BadRequestError(
      `Cannot delete merchant account "${account.displayName || account.externalMerchantId}" because it has ${account._count.transactionCosts} transaction cost record(s). ` +
        `Deactivate the account instead.`,
    )
  }

  // Check if account is being used in venue configs
  const venueConfigs = await prisma.venuePaymentConfig.count({
    where: {
      OR: [{ primaryAccountId: id }, { secondaryAccountId: id }, { tertiaryAccountId: id }],
    },
  })

  if (account._count.costStructures > 0 || venueConfigs > 0) {
    throw new BadRequestError(
      `Cannot delete merchant account because it's in use (${account._count.costStructures} cost structures, ${venueConfigs} venue configs). Deactivate instead.`,
    )
  }

  // Check if any terminals have this merchant assigned
  const terminalsUsing = await prisma.terminal.count({
    where: {
      assignedMerchantIds: {
        has: id, // Check if array contains this merchant ID
      },
    },
  })

  if (terminalsUsing > 0) {
    const terminals = await prisma.terminal.findMany({
      where: { assignedMerchantIds: { has: id } },
      select: { name: true, serialNumber: true },
    })

    throw new BadRequestError(
      `Cannot delete merchant account "${account.displayName}" because it's assigned to ${terminalsUsing} terminal(s): ${terminals.map(t => `${t.name} (${t.serialNumber})`).join(', ')}. Remove assignments first.`,
    )
  }

  await prisma.merchantAccount.delete({
    where: { id },
  })

  logger.warn('Merchant account deleted', {
    accountId: id,
    externalMerchantId: account.externalMerchantId,
  })
}

/**
 * Get terminals that have a merchant account assigned
 * @param merchantAccountId Merchant account ID
 * @returns List of terminals using this merchant account
 */
export async function getTerminalsByMerchantAccount(merchantAccountId: string) {
  const terminals = await prisma.terminal.findMany({
    where: {
      assignedMerchantIds: {
        has: merchantAccountId,
      },
    },
    select: {
      id: true,
      name: true,
      serialNumber: true,
      venue: {
        select: {
          id: true,
          name: true,
          slug: true,
        },
      },
    },
  })

  return terminals
}

/**
 * Remove merchant account from a terminal's assignedMerchantIds
 * @param terminalId Terminal ID
 * @param merchantAccountId Merchant account ID to remove
 */
export async function removeMerchantFromTerminal(terminalId: string, merchantAccountId: string) {
  const terminal = await prisma.terminal.findUnique({
    where: { id: terminalId },
    select: { assignedMerchantIds: true, name: true, serialNumber: true },
  })

  if (!terminal) {
    throw new NotFoundError(`Terminal ${terminalId} not found`)
  }

  const updatedIds = terminal.assignedMerchantIds.filter(id => id !== merchantAccountId)

  await prisma.terminal.update({
    where: { id: terminalId },
    data: { assignedMerchantIds: updatedIds },
  })

  logger.info('Merchant account removed from terminal', {
    terminalId,
    terminalName: terminal.name,
    serialNumber: terminal.serialNumber,
    merchantAccountId,
  })

  return { success: true }
}

/**
 * Toggle whether a single terminal serves a merchant, preserving venue-slot
 * inheritance (mirrors resolveEffectiveTerminals + terminal.tpv.controller.ts).
 *
 * `effective(T)` = T.assignedMerchantIds if non-empty, else the venue's slotted
 * merchants (what an unrestricted terminal inherits).
 *  - serves=true  → assignedMerchantIds := unique(effective ∪ {M}) — pre-seeds an
 *    inherited terminal with what it already served, so nothing is dropped.
 *  - serves=false → assignedMerchantIds := effective \ {M}.
 *
 * Guard: never leave the array empty when that would re-inherit M (M still in the
 * venue slots) — the "only account on the venue" edge case → reject with an
 * actionable message instead of silently re-serving.
 */
export async function setTerminalServesMerchant(input: {
  merchantAccountId: string
  terminalId: string
  serves: boolean
}): Promise<{ terminalId: string; assignedMerchantIds: string[]; inherited: boolean }> {
  const { merchantAccountId, terminalId, serves } = input
  return prisma.$transaction(async tx => {
    const merchant = await tx.merchantAccount.findUnique({ where: { id: merchantAccountId }, select: { id: true } })
    if (!merchant) throw new NotFoundError(`Merchant account ${merchantAccountId} not found`)

    const terminal = await tx.terminal.findUnique({
      where: { id: terminalId },
      select: { id: true, venueId: true, assignedMerchantIds: true },
    })
    if (!terminal) throw new NotFoundError(`Terminal ${terminalId} not found`)

    const cfg = await tx.venuePaymentConfig.findUnique({
      where: { venueId: terminal.venueId },
      select: { primaryAccountId: true, secondaryAccountId: true, tertiaryAccountId: true },
    })
    const slots = cfg ? ([cfg.primaryAccountId, cfg.secondaryAccountId, cfg.tertiaryAccountId].filter(Boolean) as string[]) : []
    const effective = terminal.assignedMerchantIds.length > 0 ? terminal.assignedMerchantIds : slots

    let next: string[]
    if (serves) {
      await assertMerchantTerminalCompatible(terminalId, merchantAccountId, tx) // throws IncompatibleDeviceError on brand mismatch
      next = [...new Set([...effective, merchantAccountId])]
    } else {
      next = effective.filter(id => id !== merchantAccountId)
      if (next.length === 0 && slots.includes(merchantAccountId)) {
        throw new BadRequestError(
          'Esta es la única cuenta de la sucursal; para que la terminal deje de procesarla, asigna otra cuenta al slot de la sucursal o cambia el slot.',
        )
      }
    }

    await tx.terminal.update({ where: { id: terminalId }, data: { assignedMerchantIds: { set: next } } })
    logger.info('Terminal merchant assignment updated', { terminalId, merchantAccountId, serves, assignedMerchantIds: next })
    return { terminalId, assignedMerchantIds: next, inherited: next.length === 0 }
  })
}

/**
 * Terminals that can be NEWLY assigned to serve this merchant from the merchant
 * detail page: brand-compatible terminals in the venues where the merchant is
 * slotted that don't already serve it. Inherited (empty assignedMerchantIds)
 * terminals already serve it via the slot, so candidates are restricted
 * terminals that currently exclude this merchant.
 */
export async function getAssignableTerminals(merchantAccountId: string) {
  const cfgs = await prisma.venuePaymentConfig.findMany({
    where: {
      OR: [{ primaryAccountId: merchantAccountId }, { secondaryAccountId: merchantAccountId }, { tertiaryAccountId: merchantAccountId }],
    },
    select: { venueId: true },
  })
  const venueIds = cfgs.map(c => c.venueId)
  if (venueIds.length === 0) return []

  const merchant = await prisma.merchantAccount.findUnique({
    where: { id: merchantAccountId },
    select: { provider: { select: { code: true } } },
  })
  const compatibleBrands = merchant ? PROVIDER_DEVICE_COMPATIBILITY[merchant.provider.code] : undefined

  const terminals = await prisma.terminal.findMany({
    where: {
      venueId: { in: venueIds },
      assignedMerchantIds: { isEmpty: false }, // empty = inherits the slot = already serves M
      NOT: { assignedMerchantIds: { has: merchantAccountId } },
      ...(compatibleBrands?.length ? { brand: { in: compatibleBrands } } : {}),
    },
    select: { id: true, serialNumber: true, name: true, venueId: true, brand: true, venue: { select: { name: true } } },
  })

  return terminals.map(t => ({
    id: t.id,
    serialNumber: t.serialNumber || '',
    name: t.name,
    venueId: t.venueId,
    venueName: t.venue?.name ?? '',
    brand: t.brand,
  }))
}

/**
 * Get decrypted credentials for a merchant account
 * SECURITY: Only use this for payment processing
 * @param id Merchant account ID
 * @returns Decrypted credentials
 */
export async function getDecryptedCredentials(id: string) {
  const account = await prisma.merchantAccount.findUnique({
    where: { id },
    select: {
      id: true,
      credentialsEncrypted: true,
      active: true,
    },
  })

  if (!account) {
    throw new NotFoundError(`Merchant account ${id} not found`)
  }

  if (!account.active) {
    throw new BadRequestError(`Merchant account ${id} is not active`)
  }

  const credentials = decryptCredentials(account.credentialsEncrypted)

  logger.info('Merchant credentials decrypted', {
    accountId: id,
  })

  return credentials
}

/**
 * Auto-create ProviderCostStructure when a MerchantAccount is created
 *
 * Uses MCC lookup to determine Blumon's rates based on:
 * 1. PRIORITY: venue.type (VenueType enum from onboarding) - most reliable
 * 2. FALLBACK: businessCategory (Giro) - manual input if venue.type doesn't match
 *
 * The rates from Blumon represent what Blumon charges Avoqado (our cost).
 *
 * @param merchantAccountId - The MerchantAccount ID to link to
 * @param providerId - The PaymentProvider ID (should be Blumon)
 * @param options.venueType - The venue's type enum (e.g., 'FITNESS', 'RESTAURANT') - PRIORITY
 * @param options.businessCategory - Manual business category/giro as fallback
 * @returns The created ProviderCostStructure or null if creation failed
 */
export async function autoCreateProviderCostStructure(
  merchantAccountId: string,
  providerId: string,
  options: {
    venueType?: string | null
    businessCategory?: string | null
  },
): Promise<{ costStructure: any; mccLookup: MCCLookupResult } | null> {
  try {
    // Check if a ProviderCostStructure already exists for this merchant
    const existing = await prisma.providerCostStructure.findFirst({
      where: {
        merchantAccountId,
        active: true,
      },
    })

    if (existing) {
      logger.info(`⚡ ProviderCostStructure already exists for merchant ${merchantAccountId}, skipping auto-create`)
      return null
    }

    // Determine MCC lookup strategy
    // PRIORITY: venueType (from onboarding) → businessCategory (manual fallback)
    let mccLookup: MCCLookupResult
    let lookupSource: string

    if (options.venueType) {
      // Use venueType first (more reliable, comes from onboarding)
      mccLookup = lookupRatesByVenueType(options.venueType)
      lookupSource = `venueType:${options.venueType}`
      logger.info(`🔍 MCC lookup using venueType: ${options.venueType}`, {
        found: mccLookup.found,
        familia: mccLookup.familia,
        confidence: mccLookup.confidence,
      })
    } else if (options.businessCategory) {
      // Fallback to manual businessCategory (giro)
      mccLookup = lookupRatesByBusinessName(options.businessCategory)
      lookupSource = `businessCategory:${options.businessCategory}`
      logger.info(`🔍 MCC lookup using businessCategory: ${options.businessCategory}`, {
        found: mccLookup.found,
        familia: mccLookup.familia,
        confidence: mccLookup.confidence,
      })
    } else {
      // No lookup source provided, use default rates
      mccLookup = lookupRatesByBusinessName('otros')
      lookupSource = 'default'
      logger.warn(`⚠️ No venueType or businessCategory provided, using default rates`)
    }

    if (!mccLookup.rates) {
      logger.warn(`❌ No rates found for ${lookupSource}`)
      return null
    }

    // Convert percentage rates (e.g., 1.70) to decimal rates (e.g., 0.0170)
    // MCC lookup returns rates as percentages like 1.70 for 1.70%
    // Database stores rates as decimals like 0.0170
    const rates = {
      debitRate: mccLookup.rates.debito / 100,
      creditRate: mccLookup.rates.credito / 100,
      amexRate: mccLookup.rates.amex / 100,
      internationalRate: mccLookup.rates.internacional / 100,
    }

    // Create ProviderCostStructure
    const costStructure = await prisma.providerCostStructure.create({
      data: {
        providerId,
        merchantAccountId,
        debitRate: rates.debitRate,
        creditRate: rates.creditRate,
        amexRate: rates.amexRate,
        internationalRate: rates.internationalRate,
        fixedCostPerTransaction: 0, // Blumon typically doesn't have fixed fees
        effectiveFrom: new Date(),
        active: true,
        proposalReference: `AUTO-MCC-${mccLookup.mcc || 'DEFAULT'}-${Date.now()}`,
        notes: `Auto-creado via MCC lookup (${lookupSource}). Familia: ${mccLookup.familia || 'Otros'}, Match: ${mccLookup.matchType || 'default'}, Confidence: ${mccLookup.confidence}%`,
      },
    })

    logger.info(`✅ Auto-created ProviderCostStructure for merchant ${merchantAccountId}`, {
      costStructureId: costStructure.id,
      lookupSource,
      venueType: options.venueType,
      businessCategory: options.businessCategory,
      familia: mccLookup.familia,
      mcc: mccLookup.mcc,
      confidence: mccLookup.confidence,
      rates: {
        debit: `${mccLookup.rates.debito}%`,
        credit: `${mccLookup.rates.credito}%`,
        amex: `${mccLookup.rates.amex}%`,
        international: `${mccLookup.rates.internacional}%`,
      },
    })

    return { costStructure, mccLookup }
  } catch (error) {
    logger.error(`Failed to auto-create ProviderCostStructure for merchant ${merchantAccountId}:`, error)
    return null
  }
}

/**
 * Get MCC rate suggestion for a business name
 *
 * This is used by the frontend to show suggested rates when creating a MerchantAccount.
 * The superadmin can accept these rates or modify them.
 *
 * @param businessName - The business name to lookup
 * @returns MCCLookupResult with rates and metadata
 */
export function getMccRateSuggestion(businessName: string): MCCLookupResult {
  return lookupRatesByBusinessName(businessName)
}

/**
 * Create MerchantAccount and auto-create ProviderCostStructure
 *
 * This is a convenience function that creates both in one call.
 * Used when creating a MerchantAccount for a specific venue.
 *
 * @param data - MerchantAccount creation data
 * @param options.venueType - Venue type enum for MCC lookup (PRIORITY)
 * @param options.businessCategory - Manual business category/giro as fallback
 * @returns Created MerchantAccount and optionally ProviderCostStructure
 */
export async function createMerchantAccountWithCostStructure(
  data: CreateMerchantAccountData,
  options?: {
    venueType?: string | null
    businessCategory?: string | null
  },
): Promise<{
  merchantAccount: any
  costStructure?: any
  mccLookup?: MCCLookupResult
}> {
  // Create the MerchantAccount
  const merchantAccount = await createMerchantAccount(data)

  // If venueType or businessCategory is provided, auto-create ProviderCostStructure
  if (options?.venueType || options?.businessCategory) {
    const result = await autoCreateProviderCostStructure(merchantAccount.id, data.providerId, {
      venueType: options.venueType,
      businessCategory: options.businessCategory,
    })

    if (result) {
      return {
        merchantAccount,
        costStructure: result.costStructure,
        mccLookup: result.mccLookup,
      }
    }
  }

  return { merchantAccount }
}

// ============================================================
// Option B workaround: AngelPay auto-discovery upsert
// ============================================================

/**
 * Single AngelPay merchant entry reported by TPV (mirrors SDK
 * MerchantOption / MerchantSummary shape).
 */
export interface DiscoveredAngelPayMerchant {
  angelpayId: number // SDK MerchantOption.id (Int)
  name: string
  affiliationNumber: string
  isActive: boolean // SDK's "currently selected" — informational only, NOT our `active`
}

/**
 * Idempotent upsert of merchants auto-discovered by TPV via
 * AngelPaySDK.getUserMerchants() after a successful auth.
 *
 * Key design notes:
 * - Upsert key: (providerId=ANGELPAY, externalMerchantId=String(angelpayId)),
 *   enforced by `@@unique([providerId, externalMerchantId])` on MerchantAccount.
 * - Existing rows: only refresh display fields (`angelpayAffiliation`,
 *   `angelpayMerchantName`). NEVER flip `active` — that respects admin
 *   approval decisions in the dashboard.
 * - New rows: created with `active: false` (PENDING_REVIEW). Admin must
 *   approve via dashboard to surface the merchant in the TPV.
 * - Bypasses the AngelPayUserAccount.status==ACTIVE gate from Task 10
 *   (manual createMerchantAccount): by the time TPV reaches this endpoint
 *   the SDK has already authenticated against AngelPay, so the user IS
 *   active by definition. Re-asserting here would just create a circular
 *   chicken-and-egg failure on first onboarding.
 * - NOTE: MerchantAccount has no direct `venueId` column — the
 *   Venue ↔ MerchantAccount link lives in VenuePaymentConfig (primary /
 *   secondary / tertiary slots). Auto-discovered rows are added to the
 *   global merchant pool with `active=false` and become routable only
 *   after an admin both approves them (sets `active=true`) and wires them
 *   into a VenuePaymentConfig slot. `input.venueId` is accepted purely
 *   for audit/logging.
 */
export async function upsertDiscoveredAngelPayMerchants(input: {
  venueId: string
  merchants: DiscoveredAngelPayMerchant[]
  /**
   * Optional — when provided, the upsert links new MerchantAccount rows (and
   * replacement rows) to this AngelPayUserAccount via the
   * `angelpayUserAccountId` FK. Required for the TPV's `switchAccount(accountId)`
   * flow when a venue has more than one AngelPay login: without the link, the
   * cashier-side merchant picker can't route back to "which AngelPay account
   * owns this merchant?".
   *
   * Existing rows are never re-linked. Another login requires a new merchant row.
   */
  angelpayUserAccountId?: string
  /**
   * When true, the "zero-touch auto-onboarding" branch is SKIPPED — discovered
   * merchants that aren't placeholders and don't have an existing row are
   * returned in `skipped` instead of being silently created + auto-assigned
   * to a VenuePaymentConfig slot.
   *
   * Set by `POST /tpv/angelpay/report-discovered-merchants` when the original
   * dispatch came from the AngelPay wizard (which carries its own create+slot
   * assignment step `fullSetupAngelPayMerchant`). Without this, the wizard
   * conflicts: the TPV would auto-create the merchant + take PRIMARY,
   * then step 9 of the wizard would try to create another and fail with
   * "El slot PRIMARY ya está ocupado". Default false preserves the legacy
   * zero-touch flow for non-wizard callers.
   */
  skipAutoOnboarding?: boolean
}): Promise<{ created: number; updated: number; skipped: number }> {
  const angelpayProvider = await prisma.paymentProvider.findUnique({ where: { code: 'ANGELPAY' } })
  if (!angelpayProvider) throw new NotFoundError('PaymentProvider ANGELPAY no encontrado')
  const totals = { created: 0, updated: 0, skipped: 0 }
  for (const m of input.merchants) {
    if (!Number.isInteger(m.angelpayId) || !isNumericMerchantId(String(m.angelpayId))) {
      totals.skipped++
      continue
    }
    let replacement: { oldId: string; newId: string; slots: string[] } | undefined
    const outcome = await prisma.$transaction(async tx => {
      await lockAngelPayVenue(tx, input.venueId)
      if (input.angelpayUserAccountId) {
        const login = await tx.angelPayUserAccount.findUnique({ where: { id: input.angelpayUserAccountId } })
        if (!login || login.venueId !== input.venueId)
          throw new ValidationError('La cuenta AngelPay pertenece a otro negocio o ya no existe')
      }
      const externalMerchantId = String(m.angelpayId)
      const existing = await tx.merchantAccount.findFirst({
        where: { providerId: angelpayProvider.id, externalMerchantId, angelpayUserAccountId: input.angelpayUserAccountId ?? null },
      })
      if (existing) {
        await tx.merchantAccount.update({
          where: { id: existing.id },
          data: { angelpayAffiliation: m.affiliationNumber, angelpayMerchantName: m.name },
        })
        return 'updated' as const
      }
      // Only a reservation STILL occupying this venue's slot can be consumed.
      await tx.$queryRaw`SELECT id FROM "VenuePaymentConfig" WHERE "venueId" = ${input.venueId} FOR UPDATE`
      const config = await tx.venuePaymentConfig.findUnique({ where: { venueId: input.venueId } })
      const slotIds = config
        ? [config.primaryAccountId, config.secondaryAccountId, config.tertiaryAccountId].filter((id): id is string => !!id)
        : []
      const reservationWhere = {
        id: { in: slotIds },
        providerId: angelpayProvider.id,
        externalMerchantId: { startsWith: `AWAITING_${input.venueId}_` },
      }
      const findReservation = (angelpayUserAccountId: string | null) =>
        tx.merchantAccount.findFirst({
          where: { ...reservationWhere, angelpayUserAccountId },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        })
      const placeholder = slotIds.length
        ? ((input.angelpayUserAccountId ? await findReservation(input.angelpayUserAccountId) : null) ?? (await findReservation(null)))
        : null
      const newAccount = await tx.merchantAccount.create({
        data: {
          providerId: angelpayProvider.id,
          externalMerchantId,
          displayName: m.name,
          active: !!placeholder || !input.skipAutoOnboarding,
          credentialsEncrypted: encryptCredentials({}),
          angelpayAffiliation: m.affiliationNumber,
          angelpayMerchantName: m.name,
          angelpayUserAccountId: input.angelpayUserAccountId ?? null,
        },
      })
      if (placeholder && config) {
        const data: Record<string, string> = {}
        for (const column of ['primaryAccountId', 'secondaryAccountId', 'tertiaryAccountId'] as const) {
          if (config[column] === placeholder.id) data[column] = newAccount.id
        }
        await tx.venuePaymentConfig.update({ where: { venueId: input.venueId }, data })
        // Atomic array replacement preserves concurrent assignments and other venues.
        await tx.$executeRaw`UPDATE "Terminal" SET "assignedMerchantIds" = array_replace("assignedMerchantIds", ${placeholder.id}, ${newAccount.id})
          WHERE "venueId" = ${input.venueId} AND ${placeholder.id} = ANY("assignedMerchantIds")`
        replacement = {
          oldId: placeholder.id,
          newId: newAccount.id,
          slots: Object.entries(SLOT_TO_COLUMN)
            .filter(([, column]) => config[column] === placeholder.id)
            .map(([slot]) => slot),
        }
      } else if (!input.skipAutoOnboarding) {
        if (!config) {
          await tx.venuePaymentConfig.create({ data: { venueId: input.venueId, primaryAccountId: newAccount.id } })
        } else if (!config.secondaryAccountId) {
          await tx.venuePaymentConfig.update({ where: { venueId: input.venueId }, data: { secondaryAccountId: newAccount.id } })
        } else if (!config.tertiaryAccountId) {
          await tx.venuePaymentConfig.update({ where: { venueId: input.venueId }, data: { tertiaryAccountId: newAccount.id } })
        } else {
          logger.warn('All VenuePaymentConfig slots full — merchant created but NOT assigned', {
            venueId: input.venueId,
            merchantAccountId: newAccount.id,
          })
        }
      }
      return 'created' as const
    })
    if (replacement) {
      void logAction({
        // La terminal lo reporta sola al autenticarse: no es de quien tenga la sesión abierta.
        staffId: null,
        venueId: input.venueId,
        action: 'ANGELPAY_RESERVATION_REPLACED',
        entity: 'MerchantAccount',
        entityId: replacement.newId,
        data: replacement,
      })
    }
    totals[outcome]++
  }
  // Keep explicit NEXGO assignments in sync too: a non-empty array disables slot fallback in terminal config.
  try {
    await prisma.$transaction(async tx => {
      await lockAngelPayVenue(tx, input.venueId)
      const bound = await tx.$executeRaw`
        WITH routable AS (
          SELECT m.id, m."createdAt" FROM "MerchantAccount" m
          WHERE m."providerId" = ${angelpayProvider.id} AND m.active = true
            AND (
              EXISTS (SELECT 1 FROM "AngelPayUserAccount" a WHERE a.id = m."angelpayUserAccountId" AND a."venueId" = ${input.venueId})
              OR EXISTS (
                SELECT 1 FROM "VenuePaymentConfig" c WHERE c."venueId" = ${input.venueId}
                  AND m.id IN (c."primaryAccountId", c."secondaryAccountId", c."tertiaryAccountId")
              )
            )
        )
        UPDATE "Terminal" t SET
          "assignedMerchantIds" = t."assignedMerchantIds" || ARRAY(
            SELECT r.id FROM routable r WHERE NOT (r.id = ANY(t."assignedMerchantIds")) ORDER BY r."createdAt", r.id
          ),
          "updatedAt" = CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
        WHERE t."venueId" = ${input.venueId} AND t.brand = 'NEXGO'
          AND EXISTS (SELECT 1 FROM routable r WHERE NOT (r.id = ANY(t."assignedMerchantIds")))
      `
      if (bound > 0) logger.info('Auto-bound AngelPay merchants to NEXGO terminals', { venueId: input.venueId, terminalsTouched: bound })
    })
  } catch (error) {
    logger.warn('Auto-bind AngelPay merchants to NEXGO terminals failed', {
      venueId: input.venueId,
      error: error instanceof Error ? error.message : String(error),
    })
  }
  return totals
}

// ============================================================================
// Option B closure: approve auto-discovered AngelPay merchant + auto-attach
// to a VenuePaymentConfig slot in one atomic operation (mirrors Blumon's
// auto-attach pattern, but targets VenuePaymentConfig slots instead of the
// Terminal.assignedMerchantIds bag because AngelPay is intent-routed and
// terminal-agnostic).
// ============================================================================

export type VenuePaymentSlot = 'PRIMARY' | 'SECONDARY' | 'TERTIARY'

const SLOT_TO_COLUMN: Record<VenuePaymentSlot, 'primaryAccountId' | 'secondaryAccountId' | 'tertiaryAccountId'> = {
  PRIMARY: 'primaryAccountId',
  SECONDARY: 'secondaryAccountId',
  TERTIARY: 'tertiaryAccountId',
}

/**
 * Approve an auto-discovered AngelPay MerchantAccount AND wire it into a
 * VenuePaymentConfig slot in a single transaction.
 *
 * Mirrors the spirit of Blumon's auto-attach (Blumon attaches a freshly
 * fetched MerchantAccount to Terminals with matching serials in the same
 * controller flow). For AngelPay, the equivalent "where does this routable
 * thing live" is the VenuePaymentConfig (PRIMARY/SECONDARY/TERTIARY), so
 * approval = flip `active=true` + write the chosen slot in one shot.
 *
 * Semantics:
 *  - Validates the MerchantAccount is providerCode=ANGELPAY and currently
 *    inactive (PENDING_REVIEW). Refuses to "re-approve" an active one (no-op).
 *  - Validates the venue exists.
 *  - Inside a single `prisma.$transaction`:
 *      1. Update MerchantAccount.active = true
 *      2. Upsert VenuePaymentConfig for the venue, writing only the chosen
 *         slot. If no config exists, create one with this merchant in the
 *         chosen slot (when slot=SECONDARY or TERTIARY, that is impossible
 *         because primaryAccountId is non-null in the schema — we surface a
 *         clear 400 error in that edge case instead of silently demoting to
 *         primary).
 *      3. If the chosen slot is already occupied by a *different* merchant,
 *         throw ConflictError (409) — operator must choose another slot or
 *         unassign the incumbent first.
 *
 * Returns the updated MerchantAccount + the resulting VenuePaymentConfig.
 */
export async function approveDiscoveredAngelPayMerchant(input: {
  venueId: string
  merchantAccountId: string
  slot: VenuePaymentSlot
  /**
   * Optional per-terminal scoping. When non-empty, the merchant is pushed onto
   * each `Terminal.assignedMerchantIds` (idempotent) so the TPV config endpoint
   * only surfaces this merchant on the listed terminals. When omitted or empty,
   * the merchant is available on every venue terminal via VenuePaymentConfig
   * inheritance (Terminal.assignedMerchantIds=[] → fallback path).
   */
  terminalIds?: string[]
  /** Candado de posiciones (tarifa al comercio, paso 1). */
  positionConfirmations?: ConfirmacionDePosiciones
}): Promise<{
  merchantAccount: Awaited<ReturnType<typeof prisma.merchantAccount.findUnique>>
  venuePaymentConfig: Awaited<ReturnType<typeof prisma.venuePaymentConfig.findUnique>>
  positionChanges: CambioDePosicion[]
}> {
  const { venueId, merchantAccountId, slot, terminalIds } = input

  // ---- Pre-flight validation (outside transaction so errors don't roll back nothing) ----
  const venue = await prisma.venue.findUnique({ where: { id: venueId } })
  if (!venue) {
    throw new NotFoundError(`Venue ${venueId} not found`)
  }

  const merchantAccount = await prisma.merchantAccount.findUnique({
    where: { id: merchantAccountId },
    include: { provider: true },
  })
  if (!merchantAccount) {
    throw new NotFoundError(`MerchantAccount ${merchantAccountId} not found`)
  }
  if (merchantAccount.provider.code !== 'ANGELPAY') {
    throw new BadRequestError(
      `MerchantAccount ${merchantAccountId} is not an AngelPay merchant (provider=${merchantAccount.provider.code})`,
    )
  }
  if (!isNumericMerchantId(merchantAccount.externalMerchantId)) {
    throw new ValidationError('Esta reserva aún no tiene un comercio AngelPay válido. Descúbrelo desde la terminal antes de activarla.')
  }
  if (merchantAccount.active) {
    throw new BadRequestError(`MerchantAccount ${merchantAccountId} is already active — nothing to approve`)
  }

  const slotColumn = SLOT_TO_COLUMN[slot]
  if (!slotColumn) {
    throw new BadRequestError(`Invalid slot "${slot}" — must be PRIMARY, SECONDARY, or TERTIARY`)
  }

  // ---- Transaction: flip active + assign slot ----
  let positionChanges: CambioDePosicion[] = []
  const result = await prisma.$transaction(async tx => {
    // Codex p12-r4 #2: el candado de posiciones ANTES de tocar la cuenta, en el mismo orden que el asistente AngelPay.
    await tomarCandado(tx, { venueId })
    await assertAngelPayLoginsInVenue(venueId, [merchantAccountId], tx)
    const updatedMerchant = await tx.merchantAccount.update({
      where: { id: merchantAccountId },
      data: { active: true },
      include: { provider: true },
    })

    const existingConfig = await tx.venuePaymentConfig.findUnique({
      where: { venueId },
    })
    // Sin configuración propia se crea una con sólo PRIMARY: las cuentas heredadas de la organización dejan de usarse
    // (Codex p12-r1 #3). Con configuración propia, sólo se llena la posición elegida (vacía o ya con esta cuenta).
    positionChanges = await exigirConfirmacionDePosiciones(tx, {
      objetivo: { venueId },
      siguiente: existingConfig ? { [slot]: merchantAccountId } : { PRIMARY: merchantAccountId, SECONDARY: null, TERTIARY: null },
      confirmaciones: input.positionConfirmations,
      cuentaAnteriorYaVerificada: true,
    })

    let updatedConfig

    if (!existingConfig) {
      // No config exists — must create one. Schema requires primaryAccountId,
      // so we can only create from scratch when slot=PRIMARY. Otherwise refuse
      // with a clear message instead of silently demoting.
      if (slot !== 'PRIMARY') {
        throw new BadRequestError(`Venue ${venueId} has no payment config yet — first approval must target the PRIMARY slot to seed it.`)
      }
      updatedConfig = await tx.venuePaymentConfig.create({
        data: {
          venueId,
          primaryAccountId: merchantAccountId,
          routingRules: {},
          preferredProcessor: 'AUTO',
        },
        include: {
          primaryAccount: { include: { provider: true } },
          secondaryAccount: { include: { provider: true } },
          tertiaryAccount: { include: { provider: true } },
        },
      })
    } else {
      // Conflict check: slot occupied by a *different* merchant?
      const occupantId = (existingConfig as any)[slotColumn] as string | null | undefined
      if (occupantId && occupantId !== merchantAccountId) {
        throw new ConflictError(
          `Slot ${slot} is already occupied by another merchant (${occupantId}). ` +
            `Choose another slot or unassign the current merchant first.`,
        )
      }
      updatedConfig = await tx.venuePaymentConfig.update({
        where: { venueId },
        data: { [slotColumn]: merchantAccountId },
        include: {
          primaryAccount: { include: { provider: true } },
          secondaryAccount: { include: { provider: true } },
          tertiaryAccount: { include: { provider: true } },
        },
      })
    }

    // ---- Optional per-terminal scoping ----
    // Empty/undefined `terminalIds` means "no per-terminal restriction" — the
    // terminal config endpoint falls back to VenuePaymentConfig inheritance
    // when `Terminal.assignedMerchantIds` is empty. Non-empty means "restrict
    // to these terminals only" — we push the merchant id to each terminal's
    // assignedMerchantIds (idempotent: skip if already present).
    if (terminalIds && terminalIds.length > 0) {
      for (const terminalId of terminalIds) {
        const terminal = await tx.terminal.findUnique({
          where: { id: terminalId },
          select: { id: true, venueId: true, assignedMerchantIds: true },
        })
        if (!terminal) {
          throw new BadRequestError(`Terminal ${terminalId} not found`)
        }
        if (terminal.venueId !== venueId) {
          throw new BadRequestError(`Terminal ${terminalId} does not belong to venue ${venueId}`)
        }
        // Task 11 — brand-compat guard. Rejects e.g. PAX terminal + ANGELPAY merchant.
        await assertMerchantTerminalCompatible(terminalId, merchantAccountId, tx)

        const current = terminal.assignedMerchantIds ?? []
        if (!current.includes(merchantAccountId)) {
          await tx.terminal.update({
            where: { id: terminalId },
            data: { assignedMerchantIds: { set: [...current, merchantAccountId] } },
          })
        }
      }
    }

    return { merchantAccount: updatedMerchant, venuePaymentConfig: updatedConfig, positionChanges }
  })

  logger.info('AngelPay discovered merchant approved + assigned to venue slot', {
    event: 'angelpay.discovered_merchant_approved',
    venueId,
    merchantAccountId,
    slot,
    externalMerchantId: merchantAccount.externalMerchantId,
    terminalIds: terminalIds && terminalIds.length > 0 ? terminalIds : undefined,
  })

  return result
}

// ============================================================================
// Placeholder reservation flow: admin reserves a VenuePaymentConfig slot for
// an AngelPay merchant WITHOUT having the real Merchant ID / Affiliation
// numbers (those come from AngelPay/TPV). When the TPV authenticates and
// reports the discovered merchants, `upsertDiscoveredAngelPayMerchants`
// transfers the AWAITING reservation to a NEW real row, preserving the old row.
// ============================================================================

export async function reserveAngelPaySlot(input: {
  venueId: string
  slot?: VenuePaymentSlot
  displayName?: string
  /**
   * Optional — when the admin knows up-front which AngelPay login should own
   * the merchant (multi-account venue: dashboard offers a per-account
   * "reservar slot" button), link the placeholder to that account so the
   * subsequent discovery upgrade lands on the correct AngelPay user. When
   * omitted, the placeholder is unlinked and the next discovery run that
   * matches it lazily back-fills the FK.
   */
  angelpayUserAccountId?: string
  /** Candado de posiciones (tarifa al comercio, paso 1). */
  positionConfirmations?: ConfirmacionDePosiciones
}): Promise<{ merchantAccountId: string; slot: VenuePaymentSlot; externalMerchantId: string; positionChanges: CambioDePosicion[] }> {
  const angelpayProvider = await prisma.paymentProvider.findUnique({ where: { code: 'ANGELPAY' } })
  if (!angelpayProvider) {
    throw new NotFoundError('PaymentProvider ANGELPAY not found — was seed.ts run?')
  }

  // Synthetic externalMerchantId that includes venueId for fast lookup later
  // (see upsertDiscoveredAngelPayMerchants placeholder match).
  const placeholderExternalId = `AWAITING_${input.venueId}_${Date.now()}`

  return prisma.$transaction(async tx => {
    await lockAngelPayVenue(tx, input.venueId)
    if (input.angelpayUserAccountId) {
      const login = await tx.angelPayUserAccount.findUnique({ where: { id: input.angelpayUserAccountId } })
      if (!login || login.venueId !== input.venueId) throw new ValidationError('La cuenta AngelPay pertenece a otro negocio o ya no existe')
    }
    const placeholder = await tx.merchantAccount.create({
      data: {
        providerId: angelpayProvider.id,
        externalMerchantId: placeholderExternalId,
        displayName: input.displayName || 'AngelPay (esperando TPV)',
        active: false, // Discovery creates a separate real account; the reservation stays inactive.
        credentialsEncrypted: encryptCredentials({}),
        angelpayAffiliation: 'PENDING',
        angelpayMerchantName: input.displayName || 'Pendiente',
        ...(input.angelpayUserAccountId && { angelpayUserAccountId: input.angelpayUserAccountId }),
      },
    })
    await assertAngelPayLoginsInVenue(input.venueId, [placeholder.id], tx)

    // Pick the slot: admin-specified, or first empty if not specified.
    await tomarCandado(tx, { venueId: input.venueId })
    const existingConfig = await tx.venuePaymentConfig.findUnique({
      where: { venueId: input.venueId },
    })
    // Candado de posiciones: la misma elección de posición que abajo, revisada antes de escribir.
    const posicionReservada: VenuePaymentSlot | null = !existingConfig
      ? 'PRIMARY'
      : input.slot
        ? input.slot
        : !existingConfig.secondaryAccountId
          ? 'SECONDARY'
          : !existingConfig.tertiaryAccountId
            ? 'TERTIARY'
            : null
    let positionChanges: CambioDePosicion[] = []
    if (posicionReservada) {
      positionChanges = await exigirConfirmacionDePosiciones(tx, {
        objetivo: { venueId: input.venueId },
        siguiente: existingConfig ? { [posicionReservada]: placeholder.id } : { PRIMARY: placeholder.id, SECONDARY: null, TERTIARY: null },
        confirmaciones: input.positionConfirmations,
        cuentaAnteriorYaVerificada: true,
      })
    }

    let assignedSlot: VenuePaymentSlot
    if (!existingConfig) {
      // No config exists — create with the placeholder in primary (only slot
      // legal at creation since primaryAccountId is non-null).
      await tx.venuePaymentConfig.create({
        data: { venueId: input.venueId, primaryAccountId: placeholder.id },
      })
      assignedSlot = 'PRIMARY'
    } else if (input.slot) {
      // Admin specified a slot — honor it if empty, throw otherwise.
      const slotColumn = SLOT_TO_COLUMN[input.slot]
      const currentOccupant = (existingConfig as any)[slotColumn]
      if (currentOccupant) {
        throw new ConflictError(`El slot ${input.slot} ya está ocupado. Escoge otro slot o libéralo primero.`)
      }
      await tx.venuePaymentConfig.update({
        where: { venueId: input.venueId },
        data: { [slotColumn]: placeholder.id },
      })
      assignedSlot = input.slot
    } else {
      // Auto-pick first empty slot (skipping PRIMARY since it's non-null,
      // it's already taken by something).
      if (!existingConfig.secondaryAccountId) {
        await tx.venuePaymentConfig.update({
          where: { venueId: input.venueId },
          data: { secondaryAccountId: placeholder.id },
        })
        assignedSlot = 'SECONDARY'
      } else if (!existingConfig.tertiaryAccountId) {
        await tx.venuePaymentConfig.update({
          where: { venueId: input.venueId },
          data: { tertiaryAccountId: placeholder.id },
        })
        assignedSlot = 'TERTIARY'
      } else {
        throw new ConflictError('Los 3 slots de la sucursal están ocupados. Libera uno antes de reservar.')
      }
    }

    logger.info('AngelPay slot reserved (placeholder created)', {
      venueId: input.venueId,
      merchantAccountId: placeholder.id,
      slot: assignedSlot,
      externalMerchantId: placeholderExternalId,
    })

    return {
      merchantAccountId: placeholder.id,
      slot: assignedSlot,
      externalMerchantId: placeholderExternalId,
      positionChanges,
    }
  })
}

// ═══════════════════════════════════════════════════════════════════════════
// BLUMON REFETCH (rotate credentials without losing history)
// ═══════════════════════════════════════════════════════════════════════════

interface RefetchBlumonResult {
  id: string
  migrated: boolean
  previousPosId: string | null
  newPosId: string
  previousSerial: string | null
  newSerial: string
  blumonEnvironment: string | null
  dukptKeysAvailable: boolean
  affectedTerminalsNotified: number
  refetchedAt: string
}

/**
 * Refetch OAuth/RSA/DUKPT credentials from Blumon for an EXISTING MerchantAccount.
 *
 * Use case: a serial was reassigned to a different aggregator in Blumon's portal,
 * or the local credentials are stale/PENDING_AFFILIATION. Reaching out to Blumon
 * pulls fresh credentials issued for whichever merchant currently owns the serial.
 *
 * Safety guarantees:
 *  - Same MerchantAccount.id is preserved → no FK breaks → Payment/Settlement
 *    history stays attached.
 *  - Blumon API call happens BEFORE any DB write. If Blumon fails, nothing is
 *    persisted and the TPV keeps cobrando with the existing credentials.
 *  - DB write is atomic (single update); credentialsEncrypted is replaced
 *    wholesale (no partial state).
 *  - Layer 1 push (notifyAffectedTerminals urgent=true) tells online terminals
 *    to refresh immediately. If offline, Layer 2 (heartbeat configVersion) and
 *    Layer 3 (backend re-validation on payment) cover the recovery.
 *
 * NOT touched: externalMerchantId, displayName, blumonSerialNumber,
 * blumonEnvironment, aggregatorId, active, displayOrder, provider links.
 * Operators can edit those via the normal update endpoint if a true migration
 * across commercial entities also warrants relabeling.
 */
export async function refetchBlumonCredentials(
  id: string,
  options: { operatorUserId?: string; serialNumber?: string; brand?: string; model?: string; environment?: 'SANDBOX' | 'PRODUCTION' } = {},
): Promise<RefetchBlumonResult> {
  const existing = await prisma.merchantAccount.findUnique({
    where: { id },
    include: { provider: { select: { code: true } } },
  })

  if (!existing) {
    throw new NotFoundError(`Merchant account ${id} not found`)
  }

  if (existing.provider.code !== 'BLUMON') {
    throw new BadRequestError(`Re-fetch is only available for Blumon merchants (this is ${existing.provider.code})`)
  }

  const providerConfig: any = existing.providerConfig ?? {}

  // Resolve fetch inputs from caller, providerConfig snapshot, or DB columns.
  const serialNumber = options.serialNumber || existing.blumonSerialNumber || providerConfig.serialNumber
  const brand = options.brand || providerConfig.brand
  const model = options.model || providerConfig.model
  const environment = (options.environment || existing.blumonEnvironment || providerConfig.environment || 'PRODUCTION') as
    | 'SANDBOX'
    | 'PRODUCTION'

  if (!serialNumber) {
    throw new BadRequestError('Cannot refetch: blumonSerialNumber is missing on the merchant account and was not supplied')
  }
  if (!brand) {
    throw new BadRequestError('Cannot refetch: providerConfig.brand is missing (e.g. "PAX") and was not supplied')
  }
  if (!model) {
    throw new BadRequestError('Cannot refetch: providerConfig.model is missing (e.g. "A910S") and was not supplied')
  }
  if (environment !== 'SANDBOX' && environment !== 'PRODUCTION') {
    throw new BadRequestError(`Invalid environment "${environment}" — expected SANDBOX or PRODUCTION`)
  }

  logger.info('[Blumon Refetch] Starting credential refetch', {
    merchantAccountId: id,
    serialNumber,
    brand,
    model,
    environment,
    operatorUserId: options.operatorUserId,
  })

  // STEP 1: Pull fresh credentials from Blumon. If this throws (network,
  // serial-not-affiliated, auth error), we exit BEFORE any DB write — TPV keeps
  // cobrando with the existing credentials, zero impact.
  const fresh = await credencialesDeBlumon(environment, serialNumber, brand, model)

  const previousPosId = existing.blumonPosId
  const previousSerial = existing.blumonSerialNumber
  const migrated = previousPosId !== fresh.posId

  // STEP 2: Append audit entry to providerConfig.refetchHistory (additive — keeps any
  // prior history intact for forensics).
  const refetchedAt = new Date().toISOString()
  const refetchHistory = Array.isArray(providerConfig.refetchHistory) ? providerConfig.refetchHistory : []
  const newRefetchHistory = [
    ...refetchHistory,
    {
      at: refetchedAt,
      operatorUserId: options.operatorUserId ?? null,
      previousPosId,
      newPosId: fresh.posId,
      previousSerial,
      newSerial: fresh.serialNumber,
      migrated,
      dukptKeysAvailable: fresh.dukptKeysAvailable,
    },
  ]

  // STEP 3: Atomic write. We rewrite only credentials + Blumon-internal fields.
  // Identity fields (externalMerchantId, displayName, active, aggregatorId) are
  // deliberately untouched — those remain operator-controlled.
  const newCredentials = {
    oauthAccessToken: fresh.credentials.oauthAccessToken,
    oauthRefreshToken: fresh.credentials.oauthRefreshToken,
    oauthExpiresAt: fresh.credentials.oauthExpiresAt,
    rsaId: fresh.credentials.rsaId,
    rsaKey: fresh.credentials.rsaKey,
    ...(fresh.dukptKeysAvailable && {
      dukptKsn: fresh.credentials.dukptKsn,
      dukptKey: fresh.credentials.dukptKey,
      dukptKeyCrc32: fresh.credentials.dukptKeyCrc32,
      dukptKeyCheckValue: fresh.credentials.dukptKeyCheckValue,
    }),
  }

  const updated = await prisma.merchantAccount.update({
    where: { id },
    data: {
      credentialsEncrypted: encryptCredentials(newCredentials),
      blumonPosId: fresh.posId,
      // blumonSerialNumber sólo cambia si Blumon devolvió otro (raro pero posible).
      blumonSerialNumber: fresh.serialNumber,
      blumonMerchantId: `blumon_${fresh.serialNumber}`,
      providerConfig: {
        ...providerConfig,
        brand,
        model,
        environment,
        serialNumber: fresh.serialNumber,
        status: 'ACTIVE',
        autoFetched: true,
        autoFetchedAt: refetchedAt,
        dukptKeysAvailable: fresh.dukptKeysAvailable,
        refetchHistory: newRefetchHistory,
      },
    },
    select: {
      id: true,
      displayName: true,
      alias: true,
      externalMerchantId: true,
      blumonEnvironment: true,
    },
  })

  logger.info('[Blumon Refetch] Credentials rotated successfully', {
    merchantAccountId: id,
    previousPosId,
    newPosId: fresh.posId,
    migrated,
    dukptKeysAvailable: fresh.dukptKeysAvailable,
    operatorUserId: options.operatorUserId,
  })

  // STEP 4: Find affected terminals so we can both notify them AND return a count
  // to the operator (useful for the confirmation UI).
  const affectedTerminals = await prisma.terminal.findMany({
    where: { assignedMerchantIds: { has: id } },
    select: { id: true },
  })

  // Layer 1 PUSH — urgent=true because old credentials are now invalid and the
  // TPV must refresh before its next cobro. If the terminal is offline the
  // event is lost but Layer 2 (heartbeat configVersion) + Layer 3 (backend
  // validation on payment) recover it transparently.
  notifyAffectedTerminals(id, updated.displayName || updated.alias || updated.externalMerchantId, 'MERCHANT_UPDATED', true).catch(err => {
    logger.error('[Blumon Refetch] Failed to notify terminals (non-blocking)', {
      merchantAccountId: id,
      error: err instanceof Error ? err.message : 'Unknown error',
    })
  })

  return {
    id,
    migrated,
    previousPosId,
    newPosId: fresh.posId,
    previousSerial,
    newSerial: fresh.serialNumber,
    blumonEnvironment: updated.blumonEnvironment,
    dukptKeysAvailable: fresh.dukptKeysAvailable,
    affectedTerminalsNotified: affectedTerminals.length,
    refetchedAt,
  }
}
