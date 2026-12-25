import { Request, Response, NextFunction } from 'express'
import { z } from 'zod'
import * as merchantAccountService from '../../services/superadmin/merchantAccount.service'
import * as settlementConfigService from '../../services/superadmin/settlementConfiguration.service'
import logger from '../../config/logger'
import { logAction } from '../../services/dashboard/activity-log.service'
import AppError, { BadRequestError } from '../../errors/AppError'
import { blumonApiService } from '../../services/blumon/blumonApi.service'
import type { BlumonEnvironment } from '../../services/blumon/types'
import { createBlumonTpvService } from '../../services/tpv/blumon-tpv.service'
import { credencialesDeBlumon } from '../../services/superadmin/credencialesDeBlumon'
import prisma from '@/utils/prismaClient'
import { assertMerchantTerminalCompatible } from '@/lib/providerDeviceCompatibility'
import { IncompatibleDeviceError } from '@/errors/AppError'
import { fullSetupAngelPaySchema, registerAngelPayWebhookSchema } from '../../schemas/dashboard/angelpay-full-setup.schema'
import {
  CUENTA_NUEVA,
  POSICIONES,
  esRespuestaDelCandado,
  exigirConfirmacionDePosiciones,
  leerConfirmaciones,
  tomarCandado,
  type CambioDePosicion,
  type Objetivo,
  type Posicion,
} from '../../services/shared/candadoDePosiciones'
import { fullSetupAngelPayMerchant as fullSetupAngelPayMerchantService } from '../../services/superadmin/angelpayFullSetup.service'
import { registrarAvisoAngelPay } from '../../services/superadmin/angelpayWebhookRegistration.service'
import { angelPayIntegrationsApiClient, AngelPayIntegrationsApiError } from '../../services/integrations/angelpay-integrations-api.client'
import { ipDelCliente } from '@/utils/clientIp'

/**
 * MerchantAccount Controller
 *
 * REST API endpoints for managing merchant accounts with encrypted credentials.
 * All endpoints require SUPERADMIN role (enforced by parent router middleware).
 */

/**
 * GET /api/v1/superadmin/merchant-accounts
 * Get all merchant accounts with optional filters
 */
export async function getMerchantAccounts(req: Request, res: Response, next: NextFunction) {
  try {
    const { providerId, active } = req.query

    const filters: any = {}

    if (providerId) {
      filters.providerId = providerId as string
    }

    if (active !== undefined) {
      filters.active = active === 'true'
    }

    const accounts = await merchantAccountService.getMerchantAccounts(filters)

    res.json({
      success: true,
      data: accounts,
      count: accounts.length,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * GET /api/v1/superadmin/merchant-accounts/:id
 * Get a single merchant account by ID
 */
export async function getMerchantAccount(req: Request, res: Response, next: NextFunction) {
  try {
    const { id } = req.params
    const { includeCredentials } = req.query

    // Only decrypt credentials if explicitly requested
    const shouldIncludeCredentials = includeCredentials === 'true'

    const account = await merchantAccountService.getMerchantAccount(id, shouldIncludeCredentials)

    res.json({
      success: true,
      data: account,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * GET /api/v1/superadmin/merchant-accounts/:id/balance
 * Live balance from this account's linked FinancialAccount (via
 * `financialAccountId`, wired up through `selectAccount`).
 */
export async function getBalance(req: Request, res: Response, next: NextFunction) {
  try {
    const { id } = req.params

    const balance = await merchantAccountService.getBalance(id)

    res.json({
      success: true,
      data: balance,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * GET /api/v1/superadmin/merchant-accounts/:id/credentials
 * Get decrypted credentials for a merchant account
 * SECURITY: Only use this endpoint when needed for payment processing setup
 */
export async function getMerchantAccountCredentials(req: Request, res: Response, next: NextFunction) {
  try {
    const { id } = req.params

    const credentials = await merchantAccountService.getDecryptedCredentials(id)

    logger.warn('Merchant account credentials accessed', {
      accountId: id,
      requestedBy: (req as any).authContext?.userId,
    })

    res.json({
      success: true,
      data: credentials,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * POST /api/v1/superadmin/merchant-accounts
 * Create a new merchant account
 *
 * For Blumon accounts: credentials are optional if blumonSerialNumber is provided.
 * This allows creating "pending" accounts before Blumon affiliation is complete.
 */
export async function createMerchantAccount(req: Request, res: Response, next: NextFunction) {
  try {
    const {
      providerId,
      externalMerchantId,
      alias,
      displayName,
      active,
      displayOrder,
      credentials,
      providerConfig,
      // 🆕 Task 17: optional venue scope. When supplied, unlocks the Task 10
      // device-compatibility guard (`assertVenueHasCompatibleTerminal`) and
      // the AngelPay-specific branch in the service (requires an ACTIVE
      // `AngelPayUserAccount`). Blumon callers that omit this keep legacy
      // behavior — the service treats `venueId` as optional throughout.
      venueId,
      // Blumon-specific fields for manual account creation
      blumonSerialNumber,
      blumonEnvironment,
      blumonMerchantId,
    } = req.body

    // Validate required fields
    if (!providerId) {
      throw new BadRequestError('providerId is required')
    }

    if (!externalMerchantId) {
      throw new BadRequestError('externalMerchantId is required')
    }

    // For Blumon accounts: credentials are optional if serial number is provided
    // This allows creating "pending" accounts before affiliation is complete
    const isBlumonPendingAccount = blumonSerialNumber && (!credentials || !credentials.merchantId || !credentials.apiKey)

    if (!isBlumonPendingAccount) {
      // Standard validation for non-Blumon or Blumon accounts with credentials
      if (!credentials || typeof credentials !== 'object') {
        throw new BadRequestError('credentials object is required')
      }

      if (!credentials.merchantId || !credentials.apiKey) {
        throw new BadRequestError('credentials must include merchantId and apiKey')
      }
    }

    const account = await merchantAccountService.createMerchantAccount({
      providerId,
      externalMerchantId,
      alias,
      displayName,
      active,
      displayOrder,
      credentials: isBlumonPendingAccount ? undefined : credentials,
      providerConfig,
      // 🆕 Task 17: forward venueId so the service-level guard added in
      // Task 10 (device compatibility + ANGELPAY ACTIVE-account check) can
      // actually fire. `undefined` for callers that don't pass it keeps the
      // pre-Task-17 path byte-for-byte identical.
      venueId,
      // Include Blumon fields if provided
      blumonSerialNumber,
      blumonEnvironment,
      blumonMerchantId,
    })

    logger.info('Merchant account created via API', {
      accountId: account.id,
      createdBy: req.authContext?.userId,
      isBlumonPendingAccount,
      blumonSerialNumber,
    })

    await logAction({
      staffId: req.authContext?.userId,
      venueId: account.provider?.code === 'ANGELPAY' ? venueId : undefined,
      action: 'MERCHANT_ACCOUNT_CREATED',
      entity: 'MerchantAccount',
      entityId: account.id,
      data: { externalMerchantId: account.externalMerchantId, providerId: account.providerId, active: account.active },
      ipAddress: ipDelCliente(req),
      userAgent: req.headers?.['user-agent'],
    })

    res.status(201).json({
      success: true,
      data: account,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * PUT /api/v1/superadmin/merchant-accounts/:id
 * Update a merchant account
 */
export async function updateMerchantAccount(req: Request, res: Response, next: NextFunction) {
  try {
    const { id } = req.params
    const {
      providerId,
      externalMerchantId,
      alias,
      displayName,
      active,
      displayOrder,
      credentials,
      providerConfig,
      // string | null → re-bind or detach the merchant's AngelPay account.
      // undefined leaves the field unchanged.
      angelpayUserAccountId,
      // Provider-specific + bank columns (editable post-alta, 2026-08-31).
      // `undefined` leaves them unchanged; `null` clears them.
      blumonSerialNumber,
      blumonPosId,
      blumonEnvironment,
      blumonMerchantId,
      angelpayAffiliation,
      angelpayMerchantName,
      clabeNumber,
      bankName,
      accountHolder,
    } = req.body

    // Only the two fields with a real domain are validated; everything else is
    // free text the provider owns. Keep this additive — the legacy dashboard
    // calls the same endpoint and must not start failing on bodies it already sends.
    const editableSchema = z.object({
      blumonEnvironment: z.enum(['SANDBOX', 'PRODUCTION']).nullish(),
      clabeNumber: z
        .string()
        .regex(/^\d{18}$/, 'El CLABE debe tener exactamente 18 dígitos')
        .nullish()
        .or(z.literal('')),
    })
    const parsed = editableSchema.safeParse({ blumonEnvironment, clabeNumber })
    if (!parsed.success) {
      throw new BadRequestError(parsed.error.issues[0]?.message ?? 'Datos inválidos')
    }

    const account = await merchantAccountService.updateMerchantAccount(
      id,
      {
        providerId,
        externalMerchantId,
        alias,
        displayName,
        active,
        displayOrder,
        credentials,
        providerConfig,
        angelpayUserAccountId,
        blumonSerialNumber,
        blumonPosId,
        blumonEnvironment,
        blumonMerchantId,
        angelpayAffiliation,
        angelpayMerchantName,
        // '' from an emptied input means "clear it", not "set empty string".
        clabeNumber: clabeNumber === '' ? null : clabeNumber,
        bankName,
        accountHolder,
      },
      { staffId: req.authContext?.userId, ipAddress: ipDelCliente(req), userAgent: req.headers?.['user-agent'] },
    )

    logger.info('Merchant account updated via API', {
      accountId: id,
      updatedBy: req.authContext?.userId,
    })

    res.json({
      success: true,
      data: account,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * PATCH /api/v1/superadmin/merchant-accounts/:id/toggle
 * Toggle merchant account active status
 */
export async function toggleMerchantAccountStatus(req: Request, res: Response, next: NextFunction) {
  try {
    const { id } = req.params

    const account = await merchantAccountService.toggleMerchantAccountStatus(id)

    logger.info('Merchant account status toggled via API', {
      accountId: id,
      newStatus: account.active,
      toggledBy: (req as any).authContext?.userId,
    })

    await logAction({
      staffId: (req as any).authContext?.userId,
      action: 'MERCHANT_ACCOUNT_STATUS_TOGGLED',
      entity: 'MerchantAccount',
      entityId: id,
      data: { active: account.active },
      ipAddress: ipDelCliente(req),
      userAgent: req.headers?.['user-agent'],
    })

    res.json({
      success: true,
      data: account,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * DELETE /api/v1/superadmin/merchant-accounts/:id
 * Delete a merchant account
 * Only allowed if no cost structures or venue configs reference it
 */
/**
 * GET /api/v1/superadmin/merchant-accounts/:id/blockers
 * Lista lo que impide borrar el merchant. Aditivo — para el borrado guiado.
 */
export async function getMerchantAccountBlockers(req: Request, res: Response, next: NextFunction) {
  try {
    const { id } = req.params
    const data = await merchantAccountService.getMerchantAccountBlockers(id)
    res.json({ success: true, data })
  } catch (error) {
    next(error)
  }
}

export async function deleteMerchantAccount(req: Request, res: Response, next: NextFunction) {
  try {
    const { id } = req.params

    await merchantAccountService.deleteMerchantAccount(id)

    logger.warn('Merchant account deleted via API', {
      accountId: id,
      deletedBy: (req as any).authContext?.userId,
    })

    await logAction({
      staffId: (req as any).authContext?.userId,
      action: 'MERCHANT_ACCOUNT_DELETED',
      entity: 'MerchantAccount',
      entityId: id,
      data: {},
      ipAddress: ipDelCliente(req),
      userAgent: req.headers?.['user-agent'],
    })

    res.json({
      success: true,
      message: 'Merchant account deleted successfully',
    })
  } catch (error) {
    next(error)
  }
}

/**
 * GET /api/v1/superadmin/merchant-accounts/:id/terminals
 * Get terminals that have this merchant account assigned
 */
export async function getTerminalsByMerchantAccount(req: Request, res: Response, next: NextFunction) {
  try {
    const { id } = req.params

    const terminals = await merchantAccountService.getTerminalsByMerchantAccount(id)

    res.json({
      success: true,
      data: terminals,
      count: terminals.length,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * DELETE /api/v1/superadmin/merchant-accounts/:id/terminals/:terminalId
 * Remove merchant account from a terminal's assignedMerchantIds
 */
export async function removeMerchantFromTerminal(req: Request, res: Response, next: NextFunction) {
  try {
    const { id, terminalId } = req.params

    await merchantAccountService.removeMerchantFromTerminal(terminalId, id)

    logger.info('Merchant account removed from terminal via API', {
      merchantAccountId: id,
      terminalId,
      removedBy: (req as any).authContext?.userId,
    })

    res.json({
      success: true,
      message: 'Merchant account removed from terminal',
    })
  } catch (error) {
    next(error)
  }
}

/**
 * PUT /api/v1/superadmin/merchant-accounts/:id/terminals/:terminalId
 * Toggle whether a single terminal serves this merchant, preserving venue-slot
 * inheritance (logic in the service). Body: { serves: boolean }.
 */
export async function setTerminalServesMerchant(req: Request, res: Response, next: NextFunction) {
  try {
    const { id, terminalId } = req.params
    const serves = req.body?.serves === true

    const data = await merchantAccountService.setTerminalServesMerchant({ merchantAccountId: id, terminalId, serves })

    await logAction({
      staffId: (req as any).authContext?.userId,
      action: serves ? 'MERCHANT_TERMINAL_ASSIGNED' : 'MERCHANT_TERMINAL_UNASSIGNED',
      entity: 'Terminal',
      entityId: terminalId,
      data: { merchantAccountId: id, serves, assignedMerchantIds: data.assignedMerchantIds },
      ipAddress: ipDelCliente(req),
      userAgent: req.headers?.['user-agent'],
    })

    res.json({ success: true, data })
  } catch (error) {
    next(error)
  }
}

/**
 * GET /api/v1/superadmin/merchant-accounts/:id/assignable-terminals
 * Brand-compatible terminals in the merchant's venues that don't already serve it.
 */
export async function getAssignableTerminals(req: Request, res: Response, next: NextFunction) {
  try {
    const data = await merchantAccountService.getAssignableTerminals(req.params.id)
    res.json({ success: true, data })
  } catch (error) {
    next(error)
  }
}

/**
 * POST /api/v1/superadmin/merchant-accounts/blumon/register
 * Register a new Blumon merchant account with auto-config from Blumon API
 *
 * **Workflow:**
 * 1. Validate serial number with Blumon API
 * 2. Fetch terminal config (posId, merchantId, credentials)
 * 3. Create MerchantAccount with Blumon-specific fields
 * 4. Create default pricing structures (provider cost + venue pricing)
 * 5. Return merchant account with all config
 *
 * **Body:**
 * ```json
 * {
 *   "venueId": "venue_xxx",
 *   "serialNumber": "2841548417",
 *   "environment": "SANDBOX",  // or "PRODUCTION"
 *   "displayName": "Cuenta Principal"  // Optional
 * }
 * ```
 *
 * **Response:**
 * ```json
 * {
 *   "success": true,
 *   "data": {
 *     "merchantAccount": { ... },
 *     "autoConfigured": true,
 *     "blumonData": {
 *       "posId": "376",
 *       "merchantId": "blumon_merchant_xxx"
 *     }
 *   }
 * }
 * ```
 */
export async function registerBlumonMerchant(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId, serialNumber, environment, displayName } = req.body

    // Validate required fields
    if (!venueId) {
      throw new BadRequestError('venueId is required')
    }

    if (!serialNumber) {
      throw new BadRequestError('serialNumber is required')
    }

    if (!environment || !['SANDBOX', 'PRODUCTION'].includes(environment)) {
      throw new BadRequestError('environment must be SANDBOX or PRODUCTION')
    }

    const blumonEnv = environment as BlumonEnvironment

    logger.info('[Blumon Registration] Starting registration', {
      venueId,
      serialNumber,
      environment: blumonEnv,
    })

    // Step 1: Validate serial number with Blumon API
    logger.info('[Blumon Registration] Step 1: Validating serial with Blumon API...')
    const validation = await blumonApiService.validateSerial(serialNumber, blumonEnv)

    if (!validation.valid) {
      logger.warn('[Blumon Registration] Serial validation failed', {
        serialNumber,
        errors: validation.errors,
      })

      throw new BadRequestError(validation.message || 'Serial number is invalid or inactive')
    }

    // Step 2: Fetch terminal config from Blumon API
    logger.info('[Blumon Registration] Step 2: Fetching terminal config from Blumon API...')
    const terminalConfig = await blumonApiService.getTerminalConfig(serialNumber, blumonEnv)

    logger.info('[Blumon Registration] Config fetched successfully', {
      posId: terminalConfig.posId,
      merchantId: terminalConfig.merchantId,
      status: terminalConfig.status,
    })

    // Step 3: Fetch pricing structure from Blumon
    logger.info('[Blumon Registration] Step 3: Fetching pricing structure...')
    const blumonPricing = await blumonApiService.getPricingStructure(terminalConfig.merchantId, blumonEnv)

    // Step 4: Create merchant account with auto-fetched config
    logger.info('[Blumon Registration] Step 4: Creating merchant account in database...')

    // TODO: Get or create Blumon PaymentProvider
    // For now, assume BLUMON provider exists in database
    // If not, this will fail - superadmin needs to create provider first

    const merchantAccountData = {
      providerId: 'BLUMON', // TODO: Fetch actual providerId from database
      externalMerchantId: terminalConfig.merchantId,
      displayName: displayName || `Blumon - ${serialNumber}`,
      active: terminalConfig.status === 'ACTIVE',
      displayOrder: 0,

      // Blumon-specific fields
      blumonSerialNumber: serialNumber,
      blumonPosId: terminalConfig.posId,
      blumonEnvironment: blumonEnv,
      blumonMerchantId: terminalConfig.merchantId,

      // Credentials (encrypted)
      credentials: terminalConfig.credentials || {},

      // Provider config
      providerConfig: {
        brand: terminalConfig.brand,
        model: terminalConfig.model,
        status: terminalConfig.status,
      },

      // Bank account info (optional, can be added later)
      clabeNumber: null,
      bankName: null,
      accountHolder: null,
    }

    // Call existing service to create merchant account
    // This handles encryption and validation
    const merchantAccount = await merchantAccountService.createMerchantAccount(merchantAccountData)

    // Step 5: Create provider cost structure
    logger.info('[Blumon Registration] Step 5: Creating pricing structures...')

    // TODO: Create ProviderCostStructure and VenuePricingStructure
    // using blumonPricing data with Avoqado's margin

    // For now, log the pricing data
    logger.info('[Blumon Registration] Blumon pricing structure:', blumonPricing)

    logger.info('[Blumon Registration] Registration completed successfully', {
      merchantAccountId: merchantAccount.id,
      serialNumber,
      posId: terminalConfig.posId,
    })

    res.status(201).json({
      success: true,
      data: {
        merchantAccount,
        autoConfigured: true,
        blumonData: {
          posId: terminalConfig.posId,
          merchantId: terminalConfig.merchantId,
          serialNumber,
          environment: blumonEnv,
        },
      },
      message: 'Blumon merchant account registered successfully with auto-configuration',
    })
  } catch (error) {
    logger.error('[Blumon Registration] Failed', {
      error: error instanceof Error ? error.message : error,
      stack: error instanceof Error ? error.stack : undefined,
    })

    next(error)
  }
}

/**
 * POST /api/v1/superadmin/merchant-accounts/blumon/auto-fetch
 * Auto-fetch Blumon merchant credentials using device OAuth flow
 *
 * **Workflow:**
 * 1. Calculate OAuth password: SHA256(serial + brand + model)
 * 2. Get OAuth token from Blumon Token Server
 * 3. Extract posId from JWT userId field
 * 4. Fetch RSA encryption keys
 * 5. Try to fetch DUKPT keys (optional - may not be initialized yet)
 * 6. Create MerchantAccount with encrypted credentials
 *
 * **Note:** DUKPT keys may not be available on first registration.
 * The Blumon SDK will automatically initialize them on the first payment.
 *
 * **Body:**
 * ```json
 * {
 *   "serialNumber": "2841548417",
 *   "brand": "PAX",
 *   "model": "A910S",
 *   "environment": "SANDBOX",  // or "PRODUCTION"
 *   "displayName": "Terminal Principal"  // Optional
 * }
 * ```
 *
 * **Response:**
 * ```json
 * {
 *   "success": true,
 *   "data": {
 *     "id": "ma_xxx",
 *     "serialNumber": "2841548417",
 *     "posId": "376",
 *     "displayName": "Terminal Principal",
 *     "blumonEnvironment": "SANDBOX",
 *     "dukptKeysAvailable": false
 *   },
 *   "message": "Blumon merchant account created successfully. DUKPT keys will be initialized automatically on first payment."
 * }
 * ```
 */
export async function autoFetchBlumonCredentials(req: Request, res: Response, next: NextFunction) {
  try {
    // Changed: venueName → businessCategory (Giro) as fallback for MCC lookup
    // skipCostStructure: Optional - if true, skip automatic cost structure creation (user will configure later)
    const { serialNumber, brand, model, displayName, environment = 'SANDBOX', businessCategory, skipCostStructure = false } = req.body

    // Validate required fields
    if (!serialNumber || typeof serialNumber !== 'string') {
      throw new BadRequestError('serialNumber is required and must be a string')
    }

    if (!brand || typeof brand !== 'string') {
      throw new BadRequestError('brand is required and must be a string (e.g., "PAX", "Verifone")')
    }

    if (!model || typeof model !== 'string') {
      throw new BadRequestError('model is required and must be a string (e.g., "A910S")')
    }

    if (environment !== 'SANDBOX' && environment !== 'PRODUCTION') {
      throw new BadRequestError('environment must be either "SANDBOX" or "PRODUCTION"')
    }

    logger.info('[Blumon Auto-Fetch] Starting credential fetch', {
      serialNumber,
      brand,
      model,
      environment,
      businessCategory,
      skipCostStructure,
    })

    // Auto-fetch credentials from Blumon API (D20: serial desconocido ⇒ 400 en español)
    logger.info('[Blumon Auto-Fetch] Step 1: Fetching credentials from Blumon API...')
    const merchantInfo = await credencialesDeBlumon(environment as 'SANDBOX' | 'PRODUCTION', serialNumber, brand, model)

    logger.info('[Blumon Auto-Fetch] Step 2: Credentials fetched successfully', {
      posId: merchantInfo.posId,
      serialNumber: merchantInfo.serialNumber,
      dukptKeysAvailable: merchantInfo.dukptKeysAvailable,
    })

    // Create merchant account with encrypted credentials
    logger.info('[Blumon Auto-Fetch] Step 3: Creating merchant account in database...')

    // Fetch Blumon provider ID from database
    const blumonProvider = await prisma.paymentProvider.findUnique({
      where: { code: 'BLUMON' },
    })

    if (!blumonProvider) {
      throw new BadRequestError('Blumon payment provider not found in database. Please create it first.')
    }

    // Check if merchant account already exists for this serial number
    const externalMerchantId = `blumon_${serialNumber}`
    const existingAccount = await prisma.merchantAccount.findFirst({
      where: {
        providerId: blumonProvider.id,
        externalMerchantId,
      },
      include: {
        provider: true,
      },
    })

    if (existingAccount) {
      logger.info('[Blumon Auto-Fetch] Merchant account already exists', {
        accountId: existingAccount.id,
        serialNumber,
        displayName: existingAccount.displayName,
      })

      // Return existing account with a flag indicating it was already created
      res.status(200).json({
        success: true,
        data: {
          id: existingAccount.id,
          serialNumber: existingAccount.blumonSerialNumber,
          posId: existingAccount.blumonPosId,
          displayName: existingAccount.displayName,
          blumonEnvironment: existingAccount.blumonEnvironment,
          provider: existingAccount.provider,
          alreadyExists: true,
        },
        message: `Ya existe una cuenta merchant para este terminal (${existingAccount.displayName}). Puedes editarla si necesitas actualizar las credenciales.`,
      })
      return
    }

    const merchantAccountData = {
      providerId: blumonProvider.id,
      externalMerchantId: `blumon_${serialNumber}`,
      displayName: displayName || `Blumon ${brand} ${model} - ${serialNumber}`,
      active: true,
      displayOrder: 0,

      // Blumon-specific fields
      blumonSerialNumber: merchantInfo.serialNumber,
      blumonPosId: merchantInfo.posId,
      blumonEnvironment: environment,
      blumonMerchantId: `blumon_${serialNumber}`, // Use serial as merchant ID

      // Credentials (will be encrypted by service)
      credentials: {
        oauthAccessToken: merchantInfo.credentials.oauthAccessToken,
        oauthRefreshToken: merchantInfo.credentials.oauthRefreshToken,
        oauthExpiresAt: merchantInfo.credentials.oauthExpiresAt,
        rsaId: merchantInfo.credentials.rsaId,
        rsaKey: merchantInfo.credentials.rsaKey,
        // DUKPT keys are optional - may not be initialized yet
        ...(merchantInfo.dukptKeysAvailable && {
          dukptKsn: merchantInfo.credentials.dukptKsn,
          dukptKey: merchantInfo.credentials.dukptKey,
          dukptKeyCrc32: merchantInfo.credentials.dukptKeyCrc32,
          dukptKeyCheckValue: merchantInfo.credentials.dukptKeyCheckValue,
        }),
      },

      // Provider config
      providerConfig: {
        brand,
        model,
        environment,
        autoFetched: true,
        autoFetchedAt: new Date().toISOString(),
        dukptKeysAvailable: merchantInfo.dukptKeysAvailable,
      },

      // Bank account info (optional, can be added later)
      clabeNumber: null,
      bankName: null,
      accountHolder: null,
    }

    const merchantAccount = await merchantAccountService.createMerchantAccount(merchantAccountData)

    logger.info('[Blumon Auto-Fetch] Merchant account created successfully', {
      merchantAccountId: merchantAccount.id,
      serialNumber,
      posId: merchantInfo.posId,
      dukptKeysAvailable: merchantInfo.dukptKeysAvailable,
    })

    // Step 4: Find venue via terminal to get venueType for MCC lookup
    // PRIORITY: venue.type (from onboarding) → businessCategory (manual fallback)
    let costStructureResult: Awaited<ReturnType<typeof merchantAccountService.autoCreateProviderCostStructure>> = null
    let venueType: string | null = null

    // Try to find venue via terminal with matching serial
    const terminalWithVenue = await prisma.terminal.findFirst({
      where: {
        OR: [{ serialNumber }, { serialNumber: { endsWith: serialNumber } }, { serialNumber: { contains: serialNumber } }],
      },
      include: {
        venue: {
          select: {
            id: true,
            name: true,
            type: true,
          },
        },
      },
    })

    if (terminalWithVenue?.venue?.type) {
      venueType = terminalWithVenue.venue.type
      logger.info('[Blumon Auto-Fetch] Found venue via terminal', {
        venueId: terminalWithVenue.venue.id,
        venueName: terminalWithVenue.venue.name,
        venueType: terminalWithVenue.venue.type,
      })
    }

    // Auto-create ProviderCostStructure if we have venueType or businessCategory AND not skipped by user
    if (skipCostStructure) {
      logger.info('[Blumon Auto-Fetch] Skipping ProviderCostStructure - user requested to configure later')
    } else if (venueType || businessCategory) {
      logger.info('[Blumon Auto-Fetch] Step 4a: Creating ProviderCostStructure via MCC lookup...', {
        venueType,
        businessCategory,
        priority: venueType ? 'venueType' : 'businessCategory',
      })

      costStructureResult = await merchantAccountService.autoCreateProviderCostStructure(merchantAccount.id, blumonProvider.id, {
        venueType, // PRIORITY: from venue (onboarding)
        businessCategory: typeof businessCategory === 'string' ? businessCategory : null, // FALLBACK: manual input
      })

      if (costStructureResult) {
        logger.info('[Blumon Auto-Fetch] ProviderCostStructure created successfully', {
          costStructureId: costStructureResult.costStructure.id,
          familia: costStructureResult.mccLookup.familia,
          confidence: costStructureResult.mccLookup.confidence,
          usedSource: venueType ? 'venueType' : 'businessCategory',
        })
      }
    } else {
      logger.info('[Blumon Auto-Fetch] Skipping ProviderCostStructure - no venueType or businessCategory available')
    }

    // Step 5: Auto-attach to terminals with matching serial number
    // Note: Terminal serialNumber may have prefix (e.g., "AVQD-2841548417") while
    // Blumon returns raw serial ("2841548417"), so we search with contains/endsWith
    logger.info('[Blumon Auto-Fetch] Step 4: Looking for terminals to auto-attach...')
    const terminalsWithSerial = await prisma.terminal.findMany({
      where: {
        OR: [
          { serialNumber }, // Exact match
          { serialNumber: { endsWith: serialNumber } }, // Match suffix (e.g., "AVQD-2841548417" ends with "2841548417")
          { serialNumber: { contains: serialNumber } }, // Contains (fallback)
        ],
      },
      select: {
        id: true,
        name: true,
        serialNumber: true,
        assignedMerchantIds: true,
      },
    })

    const attachedTerminals: Array<{ id: string; name: string | null }> = []

    if (terminalsWithSerial.length > 0) {
      for (const terminal of terminalsWithSerial) {
        // Check if merchant is not already attached
        if (!terminal.assignedMerchantIds.includes(merchantAccount.id)) {
          // Provider ↔ device-brand compatibility guard (Task 11 / validation
          // point #2). Auto-attach paths SKIP incompatible terminals instead of
          // failing the whole flow — a stale PAX terminal with a matching serial
          // shouldn't block creating an ANGELPAY merchant account.
          try {
            await assertMerchantTerminalCompatible(terminal.id, merchantAccount.id)
          } catch (err) {
            if (err instanceof IncompatibleDeviceError) {
              logger.warn('[Blumon Auto-Fetch] Skipping incompatible terminal', {
                terminalId: terminal.id,
                merchantAccountId: merchantAccount.id,
                reason: err.message,
              })
              continue
            }
            throw err
          }

          await prisma.terminal.update({
            where: { id: terminal.id },
            data: {
              assignedMerchantIds: {
                push: merchantAccount.id,
              },
            },
          })
          attachedTerminals.push({ id: terminal.id, name: terminal.name })
          logger.info('[Blumon Auto-Fetch] Auto-attached merchant to terminal', {
            terminalId: terminal.id,
            terminalName: terminal.name,
            merchantAccountId: merchantAccount.id,
          })
        }
      }

      // Notify terminals about the new merchant (they now have it in assignedMerchantIds)
      if (attachedTerminals.length > 0) {
        await merchantAccountService.notifyAffectedTerminals(
          merchantAccount.id,
          merchantAccount.displayName || `Blumon ${serialNumber}`,
          'MERCHANT_ADDED',
          false,
        )
        logger.info(`[Blumon Auto-Fetch] Auto-attached to ${attachedTerminals.length} terminal(s)`, {
          terminalIds: attachedTerminals.map(t => t.id),
        })
      }
    } else {
      logger.info('[Blumon Auto-Fetch] No terminals found with matching serial number for auto-attach', {
        serialNumber,
      })
    }

    const baseMessage = merchantInfo.dukptKeysAvailable
      ? 'Blumon credentials fetched and merchant account created successfully'
      : 'Blumon merchant account created successfully. DUKPT keys will be initialized automatically on first payment.'

    const costStructureMessage = costStructureResult
      ? ` Provider cost structure auto-created (${costStructureResult.mccLookup.familia}, ${costStructureResult.mccLookup.confidence}% confidence).`
      : ''

    const terminalMessage = attachedTerminals.length > 0 ? ` Auto-attached to ${attachedTerminals.length} terminal(s).` : ''

    const message = baseMessage + costStructureMessage + terminalMessage

    res.status(201).json({
      success: true,
      data: {
        id: merchantAccount.id,
        serialNumber: merchantInfo.serialNumber,
        posId: merchantInfo.posId,
        displayName: merchantAccount.displayName,
        blumonEnvironment: environment,
        dukptKeysAvailable: merchantInfo.dukptKeysAvailable,
        autoAttached: {
          terminalIds: attachedTerminals.map(t => t.id),
          terminals: attachedTerminals,
          count: attachedTerminals.length,
        },
        // Include cost structure result if created
        costStructure: costStructureResult?.costStructure || null,
        mccLookup: costStructureResult?.mccLookup
          ? {
              found: costStructureResult.mccLookup.found,
              mcc: costStructureResult.mccLookup.mcc,
              familia: costStructureResult.mccLookup.familia,
              rates: costStructureResult.mccLookup.rates,
              confidence: costStructureResult.mccLookup.confidence,
            }
          : null,
      },
      message,
    })
  } catch (error: any) {
    if (error instanceof AppError && error.statusCode < 500) {
      // Dato mal escrito (p. ej. serial que Blumon no conoce, D20): aviso, sin stack.
      logger.warn('[Blumon Auto-Fetch] Rechazado', { statusCode: error.statusCode, motivo: error.message }) // `message` en el meta pisaría el texto (winston)
    } else {
      logger.error('[Blumon Auto-Fetch] Failed', {
        error: error instanceof Error ? error.message : error,
        stack: error instanceof Error ? error.stack : undefined,
      })
    }

    next(error)
  }
}

/**
 * GET /api/v1/superadmin/merchant-accounts/mcc-lookup
 * Get MCC rate suggestion for a business name
 *
 * Uses Blumon MCC lookup to suggest provider cost rates based on business type.
 * The frontend can show these suggested rates when creating a MerchantAccount.
 *
 * **Query Params:**
 * - businessName: The business name to lookup (required)
 *
 * **Response:**
 * ```json
 * {
 *   "success": true,
 *   "data": {
 *     "found": true,
 *     "mcc": "5812",
 *     "familia": "Restaurantes",
 *     "rates": {
 *       "credito": 1.70,
 *       "debito": 1.63,
 *       "internacional": 3.30,
 *       "amex": 3.00
 *     },
 *     "matchType": "partial_synonym",
 *     "matchedTerm": "restaurante",
 *     "confidence": 85
 *   }
 * }
 * ```
 */
export async function getMccRateSuggestion(req: Request, res: Response, next: NextFunction) {
  try {
    const { businessName } = req.query

    if (!businessName || typeof businessName !== 'string') {
      throw new BadRequestError('businessName query parameter is required')
    }

    const lookup = merchantAccountService.getMccRateSuggestion(businessName)

    logger.info('[MCC Lookup] Rate suggestion requested', {
      businessName,
      found: lookup.found,
      familia: lookup.familia,
      mcc: lookup.mcc,
      confidence: lookup.confidence,
    })

    res.json({
      success: true,
      data: {
        found: lookup.found,
        mcc: lookup.mcc,
        familia: lookup.familia,
        rates: lookup.rates,
        confidence: lookup.confidence,
        matchType: lookup.matchType,
        matchedTerm: lookup.matchedTerm,
        nota: lookup.nota,
      },
    })
  } catch (error) {
    next(error)
  }
}

/**
 * POST /api/v1/superadmin/merchant-accounts/with-cost-structure
 * Create a MerchantAccount and auto-create ProviderCostStructure
 *
 * This endpoint is used when creating a merchant account for a specific venue.
 * It automatically looks up the MCC rates and creates the ProviderCostStructure.
 *
 * **MCC Lookup Priority:**
 * 1. venueType - The VenueType enum (RESTAURANT, FITNESS, etc.) - most reliable
 * 2. businessCategory - Manual business category/giro as fallback
 *
 * **Body:**
 * ```json
 * {
 *   "providerId": "blumon_provider_id",
 *   "externalMerchantId": "blumon_xxx",
 *   "displayName": "Cuenta Principal",
 *   "venueType": "RESTAURANT",  // PRIORITY: VenueType enum for MCC lookup
 *   "businessCategory": "Taquería",  // FALLBACK: Manual giro if venueType not available
 *   "credentials": { ... },
 *   ... other MerchantAccount fields
 * }
 * ```
 *
 * **Response:**
 * ```json
 * {
 *   "success": true,
 *   "data": {
 *     "merchantAccount": { ... },
 *     "costStructure": { ... },
 *     "mccLookup": {
 *       "found": true,
 *       "familia": "Restaurantes",
 *       "rates": { ... },
 *       "confidence": 85
 *     }
 *   }
 * }
 * ```
 */
export async function createMerchantAccountWithCostStructure(req: Request, res: Response, next: NextFunction) {
  try {
    const {
      providerId,
      externalMerchantId,
      alias,
      displayName,
      active,
      displayOrder,
      credentials,
      providerConfig,
      venueType, // PRIORITY: VenueType enum for MCC lookup
      businessCategory, // FALLBACK: Manual giro
      blumonSerialNumber,
      blumonPosId,
      blumonEnvironment,
      blumonMerchantId,
      clabeNumber,
      bankName,
      accountHolder,
    } = req.body

    // Validate required fields
    if (!providerId) {
      throw new BadRequestError('providerId is required')
    }

    if (!externalMerchantId) {
      throw new BadRequestError('externalMerchantId is required')
    }

    if (!credentials || typeof credentials !== 'object') {
      throw new BadRequestError('credentials object is required')
    }

    // For Blumon, we don't require merchantId/apiKey (uses OAuth)
    // For other providers, require merchantId and apiKey
    const provider = await prisma.paymentProvider.findUnique({
      where: { id: providerId },
    })

    if (!provider) {
      throw new BadRequestError(`Payment provider ${providerId} not found`)
    }

    if (provider.code !== 'BLUMON' && (!credentials.merchantId || !credentials.apiKey)) {
      throw new BadRequestError('credentials must include merchantId and apiKey for non-Blumon providers')
    }

    const result = await merchantAccountService.createMerchantAccountWithCostStructure(
      {
        providerId,
        externalMerchantId,
        alias,
        displayName,
        active,
        displayOrder,
        credentials,
        providerConfig,
        blumonSerialNumber,
        blumonPosId,
        blumonEnvironment,
        blumonMerchantId,
        clabeNumber,
        bankName,
        accountHolder,
      },
      {
        venueType: typeof venueType === 'string' ? venueType : null,
        businessCategory: typeof businessCategory === 'string' ? businessCategory : null,
      },
    )

    logger.info('[MerchantAccount] Created with ProviderCostStructure', {
      merchantAccountId: result.merchantAccount.id,
      costStructureCreated: !!result.costStructure,
      venueType,
      businessCategory,
      mccFamilia: result.mccLookup?.familia,
      mccConfidence: result.mccLookup?.confidence,
      createdBy: (req as any).authContext?.userId,
    })

    res.status(201).json({
      success: true,
      data: {
        merchantAccount: result.merchantAccount,
        costStructure: result.costStructure,
        mccLookup: result.mccLookup
          ? {
              found: result.mccLookup.found,
              mcc: result.mccLookup.mcc,
              familia: result.mccLookup.familia,
              rates: result.mccLookup.rates,
              confidence: result.mccLookup.confidence,
              matchType: result.mccLookup.matchType,
            }
          : null,
      },
      message: result.costStructure
        ? 'Merchant account and provider cost structure created successfully'
        : 'Merchant account created successfully (no cost structure auto-created)',
    })
  } catch (error) {
    next(error)
  }
}

/**
 * POST /api/v1/superadmin/merchant-accounts/blumon/batch-auto-fetch
 * Batch auto-fetch Blumon credentials for multiple terminals
 *
 * This is a SEPARATE endpoint that processes multiple serials in parallel.
 * Each serial gets its own MerchantAccount with unique OAuth/DUKPT credentials.
 *
 * @example Request:
 * ```json
 * {
 *   "terminals": [
 *     { "serialNumber": "2841548417", "brand": "PAX", "model": "A910S" },
 *     { "serialNumber": "2841548418", "brand": "PAX", "model": "A910S" },
 *     { "serialNumber": "2841548419", "brand": "PAX", "model": "A920" }
 *   ],
 *   "environment": "PRODUCTION",
 *   "displayNamePrefix": "Terminal Cancún",
 *   "skipCostStructure": false
 * }
 * ```
 *
 * @example Response:
 * ```json
 * {
 *   "success": true,
 *   "data": {
 *     "total": 3,
 *     "successful": 2,
 *     "failed": 1,
 *     "results": [
 *       { "serialNumber": "2841548417", "success": true, "accountId": "ma_xxx", "terminalsAttached": 1 },
 *       { "serialNumber": "2841548418", "success": true, "accountId": "ma_yyy", "terminalsAttached": 1 },
 *       { "serialNumber": "2841548419", "success": false, "error": "Terminal not registered in Blumon" }
 *     ]
 *   }
 * }
 * ```
 */
export async function batchAutoFetchBlumonCredentials(req: Request, res: Response, next: NextFunction) {
  try {
    const { terminals, environment = 'SANDBOX', displayNamePrefix, skipCostStructure = false, settlementConfig } = req.body

    // Settlement config structure:
    // {
    //   enabled: boolean,
    //   dayType: 'BUSINESS_DAYS' | 'CALENDAR_DAYS',
    //   cutoffTime: '23:00',
    //   cutoffTimezone: 'America/Mexico_City',
    //   debitDays: 1,
    //   creditDays: 2,
    //   amexDays: 3,
    //   internationalDays: 3,
    //   otherDays: 2
    // }

    // Validate required fields
    if (!terminals || !Array.isArray(terminals) || terminals.length === 0) {
      throw new BadRequestError('terminals array is required and must contain at least one terminal')
    }

    if (terminals.length > 50) {
      throw new BadRequestError('Maximum 50 terminals per batch request')
    }

    if (environment !== 'SANDBOX' && environment !== 'PRODUCTION') {
      throw new BadRequestError('environment must be either "SANDBOX" or "PRODUCTION"')
    }

    // Validate each terminal entry
    for (let i = 0; i < terminals.length; i++) {
      const t = terminals[i]
      if (!t.serialNumber || typeof t.serialNumber !== 'string') {
        throw new BadRequestError(`terminals[${i}].serialNumber is required`)
      }
      if (!t.brand || typeof t.brand !== 'string') {
        throw new BadRequestError(`terminals[${i}].brand is required`)
      }
      if (!t.model || typeof t.model !== 'string') {
        throw new BadRequestError(`terminals[${i}].model is required`)
      }
    }

    logger.info('[Blumon Batch Auto-Fetch] Starting batch credential fetch', {
      terminalCount: terminals.length,
      environment,
      displayNamePrefix,
      skipCostStructure,
    })

    // Fetch Blumon provider ID
    const blumonProvider = await prisma.paymentProvider.findUnique({
      where: { code: 'BLUMON' },
    })

    if (!blumonProvider) {
      throw new BadRequestError('Blumon payment provider not found in database')
    }

    // Create Blumon TPV service
    const blumonTpvService = createBlumonTpvService(environment as 'SANDBOX' | 'PRODUCTION')

    // Process each terminal
    const results: Array<{
      serialNumber: string
      success: boolean
      accountId?: string
      displayName?: string | null
      posId?: string | null
      terminalsAttached?: number
      settlementConfigsCreated?: number
      alreadyExists?: boolean
      error?: string
    }> = []

    // Process in parallel with concurrency limit (5 at a time to avoid rate limiting)
    const CONCURRENCY = 5
    for (let i = 0; i < terminals.length; i += CONCURRENCY) {
      const batch = terminals.slice(i, i + CONCURRENCY)

      const batchResults = await Promise.allSettled(
        batch.map(async (terminal: { serialNumber: string; brand: string; model: string }) => {
          const { serialNumber, brand, model } = terminal
          const externalMerchantId = `blumon_${serialNumber}`

          try {
            // Check if already exists
            const existingAccount = await prisma.merchantAccount.findFirst({
              where: {
                providerId: blumonProvider.id,
                externalMerchantId,
              },
            })

            if (existingAccount) {
              return {
                serialNumber,
                success: true,
                accountId: existingAccount.id,
                displayName: existingAccount.displayName,
                posId: existingAccount.blumonPosId,
                terminalsAttached: 0,
                alreadyExists: true,
              }
            }

            // Fetch credentials from Blumon
            const merchantInfo = await blumonTpvService.fetchMerchantCredentials(serialNumber, brand, model)

            // Create display name
            const displayName = displayNamePrefix
              ? `${displayNamePrefix} ${terminals.indexOf(terminal) + 1}`
              : `Blumon ${brand} ${model} - ${serialNumber}`

            // Create merchant account
            const merchantAccountData = {
              providerId: blumonProvider.id,
              externalMerchantId,
              displayName,
              active: true,
              displayOrder: 0,
              credentials: {
                oauthAccessToken: merchantInfo.credentials.oauthAccessToken,
                oauthRefreshToken: merchantInfo.credentials.oauthRefreshToken,
                oauthExpiresAt: merchantInfo.credentials.oauthExpiresAt,
                rsaId: merchantInfo.credentials.rsaId,
                rsaKey: merchantInfo.credentials.rsaKey,
                ...(merchantInfo.dukptKeysAvailable && {
                  dukptKsn: merchantInfo.credentials.dukptKsn,
                  dukptKey: merchantInfo.credentials.dukptKey,
                  dukptKeyCrc32: merchantInfo.credentials.dukptKeyCrc32,
                  dukptKeyCheckValue: merchantInfo.credentials.dukptKeyCheckValue,
                }),
              },
              providerConfig: {
                brand,
                model,
                environment,
                autoFetched: true,
                autoFetchedAt: new Date().toISOString(),
                dukptKeysAvailable: merchantInfo.dukptKeysAvailable,
                batchFetch: true,
              },
              blumonSerialNumber: serialNumber,
              blumonPosId: merchantInfo.posId,
              blumonEnvironment: environment,
              blumonMerchantId: externalMerchantId,
            }

            const merchantAccount = await merchantAccountService.createMerchantAccount(merchantAccountData)

            // Auto-attach to terminals with matching serial
            const terminalsWithSerial = await prisma.terminal.findMany({
              where: {
                OR: [{ serialNumber }, { serialNumber: { endsWith: serialNumber } }, { serialNumber: { contains: serialNumber } }],
              },
            })

            let attachedCount = 0
            for (const term of terminalsWithSerial) {
              if (!term.assignedMerchantIds.includes(merchantAccount.id)) {
                // Provider ↔ device-brand compatibility guard (Task 11 / validation
                // point #2). Skip incompatible terminals in this batch auto-attach.
                try {
                  await assertMerchantTerminalCompatible(term.id, merchantAccount.id)
                } catch (err) {
                  if (err instanceof IncompatibleDeviceError) {
                    logger.warn('[Blumon Batch Auto-Fetch] Skipping incompatible terminal', {
                      terminalId: term.id,
                      merchantAccountId: merchantAccount.id,
                      reason: err.message,
                    })
                    continue
                  }
                  throw err
                }

                await prisma.terminal.update({
                  where: { id: term.id },
                  data: {
                    assignedMerchantIds: { push: merchantAccount.id },
                  },
                })
                attachedCount++
              }
            }

            // Create settlement configurations.
            // Always create (using Blumon defaults if not explicitly disabled
            // or omitted) so every Blumon merchant has a settlement schedule.
            let settlementConfigsCreated = 0
            if (settlementConfig?.enabled !== false) {
              try {
                const cfg = settlementConfig ?? {}
                const cardTypes = ['DEBIT', 'CREDIT', 'AMEX', 'INTERNATIONAL', 'OTHER'] as const
                // Blumon defaults: DEBIT/CREDIT 1d, AMEX 3d, INTERNATIONAL 3d, OTHER 2d
                const dayMapping = {
                  DEBIT: cfg.debitDays ?? 1,
                  CREDIT: cfg.creditDays ?? 1,
                  AMEX: cfg.amexDays ?? 3,
                  INTERNATIONAL: cfg.internationalDays ?? 3,
                  OTHER: cfg.otherDays ?? 2,
                }

                await settlementConfigService.bulkCreateSettlementConfigurations(
                  merchantAccount.id,
                  cardTypes.map(cardType => ({
                    cardType,
                    settlementDays: dayMapping[cardType],
                    settlementDayType: cfg.dayType || 'BUSINESS_DAYS',
                    cutoffTime: cfg.cutoffTime || '23:00',
                    cutoffTimezone: cfg.cutoffTimezone || 'America/Mexico_City',
                  })),
                  new Date(),
                  (req as any).authContext?.userId,
                )
                settlementConfigsCreated = cardTypes.length
                logger.info('[Blumon Batch Auto-Fetch] Settlement configs created', {
                  serialNumber,
                  merchantAccountId: merchantAccount.id,
                  count: settlementConfigsCreated,
                })
              } catch (settlementError: any) {
                logger.warn('[Blumon Batch Auto-Fetch] Failed to create settlement configs', {
                  serialNumber,
                  error: settlementError.message,
                })
              }
            }

            return {
              serialNumber,
              success: true,
              accountId: merchantAccount.id,
              displayName: merchantAccount.displayName,
              posId: merchantInfo.posId,
              terminalsAttached: attachedCount,
              settlementConfigsCreated,
              alreadyExists: false,
            }
          } catch (error: any) {
            logger.error('[Blumon Batch Auto-Fetch] Failed for serial', {
              serialNumber,
              error: error.message,
            })
            return {
              serialNumber,
              success: false,
              error: error.message || 'Unknown error',
            }
          }
        }),
      )

      // Collect results
      for (const result of batchResults) {
        if (result.status === 'fulfilled') {
          results.push(result.value)
        } else {
          results.push({
            serialNumber: 'unknown',
            success: false,
            error: result.reason?.message || 'Unknown error',
          })
        }
      }
    }

    const successful = results.filter(r => r.success).length
    const failed = results.filter(r => !r.success).length
    const alreadyExisted = results.filter(r => r.alreadyExists).length

    logger.info('[Blumon Batch Auto-Fetch] Completed', {
      total: terminals.length,
      successful,
      failed,
      alreadyExisted,
    })

    res.status(200).json({
      success: true,
      data: {
        total: terminals.length,
        successful,
        failed,
        alreadyExisted,
        results,
      },
      message: `Batch auto-fetch completed: ${successful} exitosos, ${failed} fallidos, ${alreadyExisted} ya existían`,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * POST /api/v1/superadmin/merchant-accounts/:id/batch-assign-terminals
 * Batch assign multiple terminals to a merchant account
 *
 * Body: { terminalIds: string[] }
 * Response: { attached: number, alreadyAttached: number, errors: string[] }
 */
export async function batchAssignTerminals(req: Request, res: Response, next: NextFunction) {
  try {
    const { id: merchantAccountId } = req.params
    const { terminalIds } = req.body

    if (!Array.isArray(terminalIds) || terminalIds.length === 0) {
      throw new BadRequestError('terminalIds es requerido y debe ser un array no vacío')
    }

    if (terminalIds.length > 100) {
      throw new BadRequestError('Máximo 100 terminales por solicitud')
    }

    // Verify merchant account exists
    const merchantAccount = await prisma.merchantAccount.findUnique({
      where: { id: merchantAccountId },
    })

    if (!merchantAccount) {
      throw new BadRequestError(`Cuenta merchant ${merchantAccountId} no encontrada`)
    }

    let attached = 0
    let alreadyAttached = 0
    const errors: string[] = []

    for (const terminalId of terminalIds) {
      try {
        const terminal = await prisma.terminal.findUnique({
          where: { id: terminalId },
          select: { id: true, name: true, assignedMerchantIds: true },
        })

        if (!terminal) {
          errors.push(`Terminal ${terminalId} no encontrada`)
          continue
        }

        if (terminal.assignedMerchantIds.includes(merchantAccountId)) {
          alreadyAttached++
          continue
        }

        // Provider ↔ device-brand compatibility guard (Task 11 / validation
        // point #2). Explicit operator-initiated batch assign — surface the
        // incompatibility as a per-terminal error so the UI can show it.
        await assertMerchantTerminalCompatible(terminalId, merchantAccountId)

        await prisma.terminal.update({
          where: { id: terminalId },
          data: {
            assignedMerchantIds: {
              push: merchantAccountId,
            },
          },
        })
        attached++
      } catch (err: any) {
        errors.push(`Error asignando terminal ${terminalId}: ${err.message}`)
      }
    }

    // Notify terminals if any were attached
    if (attached > 0) {
      await merchantAccountService.notifyAffectedTerminals(
        merchantAccountId,
        merchantAccount.displayName || merchantAccountId,
        'MERCHANT_ADDED',
        false,
      )
    }

    logger.info('[Batch Assign Terminals] Completed', {
      merchantAccountId,
      attached,
      alreadyAttached,
      errors: errors.length,
    })

    res.json({
      success: true,
      data: { attached, alreadyAttached, errors },
      message: `${attached} terminales asignadas, ${alreadyAttached} ya estaban asignadas`,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * GET /api/v1/superadmin/payment-setup/summary
 * Get full payment setup summary for a venue or organization
 *
 * Query: ?targetType=venue&targetId=xxx OR ?targetType=organization&targetId=xxx
 * Returns: merchants, terminals, costs, pricing, settlements — all in one response
 */
export async function getPaymentSetupSummary(req: Request, res: Response, next: NextFunction) {
  try {
    const { targetType, targetId } = req.query

    if (!targetType || !targetId) {
      throw new BadRequestError('targetType y targetId son requeridos')
    }

    if (targetType !== 'venue' && targetType !== 'organization') {
      throw new BadRequestError('targetType debe ser "venue" o "organization"')
    }

    const id = targetId as string

    if (targetType === 'venue') {
      // Fetch venue payment config
      const config = await prisma.venuePaymentConfig.findUnique({
        where: { venueId: id },
        include: {
          primaryAccount: {
            include: {
              provider: true,
              costStructures: { where: { active: true }, orderBy: { effectiveFrom: 'desc' }, take: 1 },
              settlementConfigs: { where: { effectiveTo: null }, orderBy: { cardType: 'asc' } },
            },
          },
          secondaryAccount: {
            include: {
              provider: true,
              costStructures: { where: { active: true }, orderBy: { effectiveFrom: 'desc' }, take: 1 },
              settlementConfigs: { where: { effectiveTo: null }, orderBy: { cardType: 'asc' } },
            },
          },
          tertiaryAccount: {
            include: {
              provider: true,
              costStructures: { where: { active: true }, orderBy: { effectiveFrom: 'desc' }, take: 1 },
              settlementConfigs: { where: { effectiveTo: null }, orderBy: { cardType: 'asc' } },
            },
          },
        },
      })

      // Fetch terminals for the venue
      const terminals = await prisma.terminal.findMany({
        where: { venueId: id },
        select: {
          id: true,
          name: true,
          serialNumber: true,
          type: true,
          brand: true,
          model: true,
          assignedMerchantIds: true,
          status: true,
        },
      })

      // Fetch pricing structures for the venue
      const pricingStructures = await prisma.venuePricingStructure.findMany({
        where: { venueId: id, active: true },
        orderBy: { effectiveFrom: 'desc' },
      })

      res.json({
        success: true,
        data: {
          targetType: 'venue',
          targetId: id,
          config,
          terminals,
          pricingStructures,
        },
      })
    } else {
      // Organization-level
      const config = await prisma.organizationPaymentConfig.findUnique({
        where: { organizationId: id },
        include: {
          primaryAccount: {
            include: {
              provider: true,
              costStructures: { where: { active: true }, orderBy: { effectiveFrom: 'desc' }, take: 1 },
              settlementConfigs: { where: { effectiveTo: null }, orderBy: { cardType: 'asc' } },
            },
          },
          secondaryAccount: {
            include: {
              provider: true,
              costStructures: { where: { active: true }, orderBy: { effectiveFrom: 'desc' }, take: 1 },
              settlementConfigs: { where: { effectiveTo: null }, orderBy: { cardType: 'asc' } },
            },
          },
          tertiaryAccount: {
            include: {
              provider: true,
              costStructures: { where: { active: true }, orderBy: { effectiveFrom: 'desc' }, take: 1 },
              settlementConfigs: { where: { effectiveTo: null }, orderBy: { cardType: 'asc' } },
            },
          },
        },
      })

      // Fetch all venues in the org to get terminals
      const venues = await prisma.venue.findMany({
        where: { organizationId: id },
        select: { id: true, name: true, slug: true },
      })

      const venueIds = venues.map(v => v.id)

      const terminals = await prisma.terminal.findMany({
        where: { venueId: { in: venueIds } },
        select: {
          id: true,
          name: true,
          serialNumber: true,
          type: true,
          brand: true,
          model: true,
          assignedMerchantIds: true,
          status: true,
          venueId: true,
        },
      })

      // Fetch org pricing structures
      const pricingStructures = await prisma.organizationPricingStructure.findMany({
        where: { organizationId: id, active: true },
        orderBy: { effectiveFrom: 'desc' },
      })

      // Fetch venue-level pricing overrides
      const venuePricingStructures = await prisma.venuePricingStructure.findMany({
        where: { venueId: { in: venueIds }, active: true },
        orderBy: { effectiveFrom: 'desc' },
      })

      res.json({
        success: true,
        data: {
          targetType: 'organization',
          targetId: id,
          config,
          venues,
          terminals,
          pricingStructures,
          venuePricingStructures,
        },
      })
    }
  } catch (error) {
    next(error)
  }
}

// D10 (14-nov): sin configuración propia, la cuenta principal es obligatoria (llave foránea): la primera va en la Principal,
// como en el asistente de AngelPay. Antes se intentaba crear con la principal vacía y tronaba con un error genérico.
const primeroLaPrincipal = (tipo: 'venue' | 'organization') =>
  new BadRequestError(
    `${tipo === 'venue' ? 'Este negocio' : 'Esta organización'} todavía no tiene cuentas de cobro propias: la primera cuenta tiene que ir en la posición «Principal».`,
  )

/**
 * POST /api/v1/superadmin/merchant-accounts/blumon/full-setup
 * Complete wizard setup: auto-fetch → assign terminals → cost structure → payment config → pricing → settlement
 *
 * Orchestrates the entire payment setup in one call for the wizard flow.
 */
export async function fullSetupBlumonMerchant(req: Request, res: Response, next: NextFunction) {
  try {
    const {
      // Merchant info
      serialNumber,
      brand,
      model,
      displayName,
      environment = 'SANDBOX',
      businessCategory,

      // Terminal assignments (additional beyond auto-match)
      additionalTerminalIds = [],

      // Cost structure overrides
      costStructureOverrides,

      // Target assignment
      target,
      accountSlot = 'PRIMARY',

      // Venue pricing
      venuePricing,

      // Settlement config
      settlementConfig,
    } = req.body

    // Validate required fields
    if (!serialNumber || typeof serialNumber !== 'string') {
      throw new BadRequestError('serialNumber es requerido')
    }
    if (!brand || typeof brand !== 'string') {
      throw new BadRequestError('brand es requerido (e.g., "PAX")')
    }
    if (!model || typeof model !== 'string') {
      throw new BadRequestError('model es requerido (e.g., "A910S")')
    }
    if (!target || !target.type || !target.id) {
      throw new BadRequestError('target es requerido con type ("venue" o "organization") e id')
    }
    if (environment !== 'SANDBOX' && environment !== 'PRODUCTION') {
      throw new BadRequestError('environment debe ser "SANDBOX" o "PRODUCTION"')
    }

    logger.info('[Full Setup] Starting complete payment setup', {
      serialNumber,
      brand,
      model,
      environment,
      target,
      accountSlot,
    })

    // Candado de posiciones (tarifa al comercio, paso 1): revisión previa SIN escribir nada, antes del paso 1, para no crear la
    // cuenta ni tocar terminales si la posición pide confirmar algo. La revisión definitiva va con la escritura del paso 5.
    const objetivoDelCandado: Objetivo = target.type === 'venue' ? { venueId: target.id } : { organizationId: target.id }
    if (!POSICIONES.includes(accountSlot)) throw new BadRequestError('accountSlot debe ser PRIMARY, SECONDARY o TERTIARY')
    const posicionDelCandado = accountSlot as Posicion
    const confirmacionesDelCandado = leerConfirmaciones(req.body.positionConfirmations)
    {
      const proveedor = await prisma.paymentProvider.findUnique({ where: { code: 'BLUMON' }, select: { id: true } })
      const yaExiste = proveedor
        ? await prisma.merchantAccount.findFirst({
            where: { providerId: proveedor.id, externalMerchantId: `blumon_${serialNumber}` },
            select: { id: true },
          })
        : null
      const configPropia =
        target.type === 'venue'
          ? await prisma.venuePaymentConfig.findUnique({ where: { venueId: target.id }, select: { id: true } })
          : await prisma.organizationPaymentConfig.findUnique({ where: { organizationId: target.id }, select: { id: true } })
      if (!configPropia && posicionDelCandado !== 'PRIMARY') throw primeroLaPrincipal(target.type)
      const cuenta = yaExiste?.id ?? CUENTA_NUEVA
      await exigirConfirmacionDePosiciones(prisma, {
        objetivo: objetivoDelCandado,
        siguiente: configPropia
          ? { [posicionDelCandado]: cuenta }
          : { PRIMARY: null, SECONDARY: null, TERTIARY: null, [posicionDelCandado]: cuenta },
        confirmaciones: confirmacionesDelCandado,
        tarifaCapturada: venuePricing ? [posicionDelCandado] : [],
        soloRevisar: true,
      })
    }

    // Step 1: Auto-fetch Blumon credentials (D20: serial desconocido ⇒ 400 en español)
    const merchantInfo = await credencialesDeBlumon(environment as 'SANDBOX' | 'PRODUCTION', serialNumber, brand, model)

    logger.info('[Full Setup] Step 1: Credentials fetched', {
      posId: merchantInfo.posId,
      dukptKeysAvailable: merchantInfo.dukptKeysAvailable,
    })

    // Step 2: Check if merchant already exists
    const blumonProvider = await prisma.paymentProvider.findUnique({
      where: { code: 'BLUMON' },
    })

    if (!blumonProvider) {
      throw new BadRequestError('Proveedor Blumon no encontrado en la base de datos')
    }

    const externalMerchantId = `blumon_${serialNumber}`
    const existingAccount = await prisma.merchantAccount.findFirst({
      where: { providerId: blumonProvider.id, externalMerchantId },
    })

    let merchantCreated = false
    let merchantAccountId: string
    let merchantDisplayName: string | null

    if (!existingAccount) {
      // Create new merchant account
      const merchantAccountData = {
        providerId: blumonProvider.id,
        externalMerchantId,
        displayName: displayName || `Blumon ${brand} ${model} - ${serialNumber}`,
        active: true,
        displayOrder: 0,
        blumonSerialNumber: merchantInfo.serialNumber,
        blumonPosId: merchantInfo.posId,
        blumonEnvironment: environment,
        blumonMerchantId: externalMerchantId,
        credentials: {
          oauthAccessToken: merchantInfo.credentials.oauthAccessToken,
          oauthRefreshToken: merchantInfo.credentials.oauthRefreshToken,
          oauthExpiresAt: merchantInfo.credentials.oauthExpiresAt,
          rsaId: merchantInfo.credentials.rsaId,
          rsaKey: merchantInfo.credentials.rsaKey,
          ...(merchantInfo.dukptKeysAvailable && {
            dukptKsn: merchantInfo.credentials.dukptKsn,
            dukptKey: merchantInfo.credentials.dukptKey,
            dukptKeyCrc32: merchantInfo.credentials.dukptKeyCrc32,
            dukptKeyCheckValue: merchantInfo.credentials.dukptKeyCheckValue,
          }),
        },
        providerConfig: {
          brand,
          model,
          environment,
          autoFetched: true,
          autoFetchedAt: new Date().toISOString(),
          dukptKeysAvailable: merchantInfo.dukptKeysAvailable,
        },
        clabeNumber: null,
        bankName: null,
        accountHolder: null,
      }

      const created = await merchantAccountService.createMerchantAccount(merchantAccountData)
      merchantAccountId = created.id
      merchantDisplayName = created.displayName
      merchantCreated = true
      logger.info('[Full Setup] Step 2: Merchant account created', { id: merchantAccountId })
    } else {
      merchantAccountId = existingAccount.id
      merchantDisplayName = existingAccount.displayName
      logger.info('[Full Setup] Step 2: Merchant account already exists', { id: merchantAccountId })
    }

    // Candado de posiciones (Codex p12-r2 #1): la posición (paso 5, con su revisión definitiva) y la tarifa capturada (paso 6,
    // sin cambios) van ANTES de tocar terminales y costo. Si el candado rechaza, sólo queda la cuenta del paso 2, sin posición
    // ni terminales; el reintento la reutiliza. Cuando sale bien, el resultado final es el mismo de siempre.
    // Step 5: Create/update payment config (venue or org)
    let paymentConfig: any = null
    const accountSlotField =
      accountSlot === 'PRIMARY' ? 'primaryAccountId' : accountSlot === 'SECONDARY' ? 'secondaryAccountId' : 'tertiaryAccountId'

    // Codex p12-r3 #1: las terminales que el operador eligió se validan (sólo lectura) ANTES de escribir la posición, para que
    // una incompatible no deje la cuenta y la tarifa puestas con el asistente en error. El paso 3 vuelve a validar al asignar.
    for (const terminalId of additionalTerminalIds as string[]) {
      const terminal = await prisma.terminal.findUnique({ where: { id: terminalId }, select: { assignedMerchantIds: true } })
      if (terminal && !terminal.assignedMerchantIds.includes(merchantAccountId)) {
        await assertMerchantTerminalCompatible(terminalId, merchantAccountId)
      }
    }

    // Misma escritura que antes, ahora dentro de una transacción con la revisión definitiva del candado.
    let positionChanges: CambioDePosicion[] = []
    paymentConfig = await prisma.$transaction(async tx => {
      await tomarCandado(tx, objetivoDelCandado)
      const existingConfig =
        target.type === 'venue'
          ? await tx.venuePaymentConfig.findUnique({ where: { venueId: target.id } })
          : await tx.organizationPaymentConfig.findUnique({ where: { organizationId: target.id } })
      // D10: la revisión previa ya lo pidió; aquí cubre la configuración que se borró en medio.
      if (!existingConfig && posicionDelCandado !== 'PRIMARY') throw primeroLaPrincipal(target.type)
      positionChanges = await exigirConfirmacionDePosiciones(tx, {
        objetivo: objetivoDelCandado,
        // Sin configuración propia se crea una con sólo esta posición: las otras dejan de heredarse (Codex p12-r1 #3).
        siguiente: existingConfig
          ? { [posicionDelCandado]: merchantAccountId }
          : { PRIMARY: null, SECONDARY: null, TERTIARY: null, [posicionDelCandado]: merchantAccountId },
        confirmaciones: confirmacionesDelCandado,
        tarifaCapturada: venuePricing ? [posicionDelCandado] : [],
      })
      if (target.type === 'venue') {
        if (existingConfig) {
          return tx.venuePaymentConfig.update({
            where: { venueId: target.id },
            data: { [accountSlotField]: merchantAccountId },
          })
        }
        // Sin configuración propia sólo se llega aquí con la Principal (D10).
        return tx.venuePaymentConfig.create({ data: { venueId: target.id, primaryAccountId: merchantAccountId } })
      }
      if (existingConfig) {
        return tx.organizationPaymentConfig.update({
          where: { organizationId: target.id },
          data: { [accountSlotField]: merchantAccountId },
        })
      }
      return tx.organizationPaymentConfig.create({ data: { organizationId: target.id, primaryAccountId: merchantAccountId } })
    })

    logger.info('[Full Setup] Step 5: Payment config saved', {
      configId: paymentConfig?.id,
      slot: accountSlot,
    })

    // Step 6: Create venue/org pricing structure
    let pricingStructure: any = null
    if (venuePricing) {
      const pricingData = {
        accountType: accountSlot as 'PRIMARY' | 'SECONDARY' | 'TERTIARY',
        debitRate: venuePricing.debitRate / 100,
        creditRate: venuePricing.creditRate / 100,
        amexRate: venuePricing.amexRate / 100,
        internationalRate: venuePricing.internationalRate / 100,
        // Flag IVA del wizard. Default null = legacy.
        includesTax: (venuePricing as any).includesTax ?? null,
        ...((venuePricing as any).taxRate !== undefined ? { taxRate: (venuePricing as any).taxRate } : {}),
        fixedFeePerTransaction: venuePricing.fixedFeePerTransaction || null,
        monthlyServiceFee: venuePricing.monthlyServiceFee || null,
        effectiveFrom: new Date(),
        active: true,
        notes: 'Creado via Payment Setup Wizard',
      }

      if (target.type === 'venue') {
        pricingStructure = await prisma.venuePricingStructure.create({
          data: { venueId: target.id, ...pricingData },
        })
      } else {
        pricingStructure = await prisma.organizationPricingStructure.create({
          data: { organizationId: target.id, ...pricingData },
        })
      }
    }

    // La bitácora del candado apunta a la tarifa que se capturó en el paso 6, no a la que tenía la posición (full-testing D4).
    if (pricingStructure) {
      for (const c of positionChanges) if (c.rate === 'CAPTURADA' && c.slot === posicionDelCandado) c.pricingId = pricingStructure.id
    }

    logger.info('[Full Setup] Step 6: Pricing structure', {
      created: !!pricingStructure,
    })

    // Step 3: Auto-attach terminals by serial + batch assign additional
    const autoAttached: string[] = []
    const terminalsWithSerial = await prisma.terminal.findMany({
      where: {
        OR: [{ serialNumber }, { serialNumber: { endsWith: serialNumber } }, { serialNumber: { contains: serialNumber } }],
      },
      select: { id: true, name: true, assignedMerchantIds: true },
    })

    for (const terminal of terminalsWithSerial) {
      if (!terminal.assignedMerchantIds.includes(merchantAccountId)) {
        // Provider ↔ device-brand compatibility guard (Task 11 / validation
        // point #2). Auto-attach: skip incompatible terminals silently.
        try {
          await assertMerchantTerminalCompatible(terminal.id, merchantAccountId)
        } catch (err) {
          if (err instanceof IncompatibleDeviceError) {
            logger.warn('[Full Setup] Skipping incompatible auto-attach terminal', {
              terminalId: terminal.id,
              merchantAccountId,
              reason: err.message,
            })
            continue
          }
          throw err
        }

        await prisma.terminal.update({
          where: { id: terminal.id },
          data: { assignedMerchantIds: { push: merchantAccountId } },
        })
        autoAttached.push(terminal.id)
      }
    }

    // Batch assign additional terminals
    let batchAttached = 0
    const skippedTerminals: Array<{ id: string; reason: string }> = []
    if (additionalTerminalIds.length > 0) {
      for (const terminalId of additionalTerminalIds) {
        const terminal = await prisma.terminal.findUnique({
          where: { id: terminalId },
          select: { id: true, assignedMerchantIds: true },
        })
        if (terminal && !terminal.assignedMerchantIds.includes(merchantAccountId)) {
          // Provider ↔ device-brand compatibility guard (Task 11 / validation point #2). Explicit operator-selected terminal: la
          // validación que rechaza va ANTES de escribir la posición (candado de posiciones, Codex p12-r3 #1). Si la terminal
          // cambió de marca después de eso (Codex p12-r4 #4), aquí ya no se lanza un error con la posición guardada: se salta y
          // se avisa en el resumen.
          try {
            await assertMerchantTerminalCompatible(terminalId, merchantAccountId)
          } catch (err) {
            if (!(err instanceof IncompatibleDeviceError)) throw err
            logger.warn('[Full Setup] Terminal elegida ya no es compatible; no se asignó', { terminalId, merchantAccountId })
            skippedTerminals.push({ id: terminalId, reason: err.message })
            continue
          }

          await prisma.terminal.update({
            where: { id: terminalId },
            data: { assignedMerchantIds: { push: merchantAccountId } },
          })
          batchAttached++
        }
      }
    }

    if (autoAttached.length > 0 || batchAttached > 0) {
      await merchantAccountService.notifyAffectedTerminals(
        merchantAccountId,
        merchantDisplayName || externalMerchantId,
        'MERCHANT_ADDED',
        false,
      )
    }

    logger.info('[Full Setup] Step 3: Terminals assigned', {
      autoAttached: autoAttached.length,
      batchAttached,
    })

    // Step 4: Cost structure (auto-create or with overrides)
    let costStructureResult: any = null
    // Determine venueType from target venue
    let venueType: string | null = null
    if (target.type === 'venue') {
      const venue = await prisma.venue.findUnique({
        where: { id: target.id },
        select: { type: true },
      })
      venueType = venue?.type || null
    }

    if (costStructureOverrides) {
      // Create with overrides
      const rates = {
        debitRate: costStructureOverrides.debitRate / 100,
        creditRate: costStructureOverrides.creditRate / 100,
        amexRate: costStructureOverrides.amexRate / 100,
        internationalRate: costStructureOverrides.internationalRate / 100,
      }

      // Check if one already exists
      const existing = await prisma.providerCostStructure.findFirst({
        where: { merchantAccountId: merchantAccountId, active: true },
      })

      if (!existing) {
        costStructureResult = await prisma.providerCostStructure.create({
          data: {
            providerId: blumonProvider.id,
            merchantAccountId: merchantAccountId,
            ...rates,
            // Flag de IVA: lo guarda tal cual venga del wizard (puede ser
            // true / false / null = legacy/desconocido). Default null.
            includesTax: (costStructureOverrides as any).includesTax ?? null,
            ...((costStructureOverrides as any).taxRate !== undefined ? { taxRate: (costStructureOverrides as any).taxRate } : {}),
            fixedCostPerTransaction: costStructureOverrides.fixedCostPerTransaction || 0,
            monthlyFee: costStructureOverrides.monthlyFee || null,
            effectiveFrom: new Date(),
            active: true,
            proposalReference: `WIZARD-SETUP-${Date.now()}`,
            notes: 'Creado via Payment Setup Wizard con tasas personalizadas',
          },
        })
      }
    } else if (venueType || businessCategory) {
      // Auto-create via MCC lookup
      costStructureResult = await merchantAccountService.autoCreateProviderCostStructure(merchantAccountId, blumonProvider.id, {
        venueType,
        businessCategory: typeof businessCategory === 'string' ? businessCategory : null,
      })
      if (costStructureResult) {
        costStructureResult = costStructureResult.costStructure
      }
    }

    logger.info('[Full Setup] Step 4: Cost structure', {
      created: !!costStructureResult,
    })

    // Step 7: Create settlement configurations.
    // Always create them (using Blumon defaults if the client didn't send any)
    // so every venue with a merchant account has a valid settlement schedule.
    let settlementsCreated = 0
    {
      const cfg = settlementConfig ?? {}
      const cardTypes = ['DEBIT', 'CREDIT', 'AMEX', 'INTERNATIONAL', 'OTHER'] as const
      // Blumon defaults: DEBIT/CREDIT 1d, AMEX 3d, INTERNATIONAL 3d, OTHER 2d
      const daysMap: Record<string, number> = {
        DEBIT: cfg.debitDays ?? 1,
        CREDIT: cfg.creditDays ?? 1,
        AMEX: cfg.amexDays ?? 3,
        INTERNATIONAL: cfg.internationalDays ?? 3,
        OTHER: cfg.otherDays ?? 2,
      }

      for (const cardType of cardTypes) {
        try {
          await settlementConfigService.createSettlementConfiguration({
            merchantAccountId: merchantAccountId,
            cardType,
            settlementDays: daysMap[cardType],
            settlementDayType: cfg.dayType || 'BUSINESS_DAYS',
            cutoffTime: cfg.cutoffTime || '23:00',
            cutoffTimezone: cfg.cutoffTimezone || 'America/Mexico_City',
            effectiveFrom: new Date(),
            createdBy: (req as any).authContext?.userId,
          })
          settlementsCreated++
        } catch (err) {
          logger.warn(`[Full Setup] Settlement config for ${cardType} may already exist`, { error: err })
        }
      }
    }

    logger.info('[Full Setup] Step 7: Settlement configs', { created: settlementsCreated })

    // Build summary
    const summary = {
      merchantAccount: {
        id: merchantAccountId,
        displayName: merchantDisplayName,
        created: merchantCreated,
        alreadyExisted: !merchantCreated,
      },
      terminals: {
        autoAttached: autoAttached.length,
        batchAttached,
        total: autoAttached.length + batchAttached,
        ...(skippedTerminals.length > 0 && { skipped: skippedTerminals }),
      },
      costStructure: costStructureResult ? { id: costStructureResult.id } : null,
      paymentConfig: paymentConfig ? { id: paymentConfig.id, slot: accountSlot } : null,
      pricingStructure: pricingStructure ? { id: pricingStructure.id } : null,
      settlements: { created: settlementsCreated },
    }

    await logAction({
      staffId: (req as any).authContext?.userId ?? null,
      action: 'MERCHANT_ACCOUNT_PROVISIONED_BLUMON',
      entity: 'MerchantAccount',
      entityId: merchantAccountId,
      data: { venueId: target?.id, serialNumber, accountSlot, environment, merchantCreated, positionChanges },
      ipAddress: ipDelCliente(req),
      userAgent: req.headers?.['user-agent'],
    })

    res.status(201).json({
      success: true,
      data: summary,
      message: `Setup completo: merchant ${merchantCreated ? 'creado' : 'existente'}, ${summary.terminals.total} terminales, pricing y settlement configurados`,
    })
  } catch (error: any) {
    if (esRespuestaDelCandado(error)) {
      // Respuesta normal del candado de posiciones (la pantalla pregunta o recarga): aviso, sin stack.
      logger.warn('[Full Setup] El candado de posiciones pide confirmar o recargar', { code: error.code, message: error.message })
    } else if (error instanceof AppError && error.statusCode < 500) {
      // Dato mal escrito (p. ej. serial que Blumon no conoce, D20): aviso, sin stack.
      logger.warn('[Full Setup] Rechazado', { statusCode: error.statusCode, motivo: error.message }) // `message` en el meta pisaría el texto (winston)
    } else {
      logger.error('[Full Setup] Failed', {
        error: error instanceof Error ? error.message : error,
        stack: error instanceof Error ? error.stack : undefined,
      })
    }
    next(error)
  }
}

/**
 * POST /api/v1/superadmin/merchant-accounts/:id/blumon/refetch
 *
 * Re-fetch OAuth/RSA/DUKPT credentials from Blumon for an existing MerchantAccount.
 * Preserves the same MerchantAccount.id (and all linked Payments, SettlementConfigs,
 * VenuePaymentConfig slots). Only rotates credentials + Blumon-internal fields.
 *
 * Body (all optional — if omitted, uses values from the existing account/providerConfig):
 *   - serialNumber?: string
 *   - brand?: string  (default from providerConfig.brand, e.g. "PAX")
 *   - model?: string  (default from providerConfig.model, e.g. "A910S")
 *   - environment?: "SANDBOX" | "PRODUCTION"
 *
 * Failure behavior: if Blumon API call fails, NO DB write happens — the TPV
 * keeps cobrando with the existing credentials. Zero-downtime by construction.
 */
export async function refetchBlumonMerchantCredentials(req: Request, res: Response, next: NextFunction) {
  try {
    const { id } = req.params
    const { serialNumber, brand, model, environment } = req.body || {}
    const operatorUserId = (req as any).authContext?.userId

    const result = await merchantAccountService.refetchBlumonCredentials(id, {
      operatorUserId,
      serialNumber,
      brand,
      model,
      environment,
    })

    logger.info('[Blumon Refetch] API success', {
      merchantAccountId: id,
      migrated: result.migrated,
      operatorUserId,
    })

    res.json({
      success: true,
      data: result,
      message: result.migrated
        ? `Credenciales rotadas. ⚠️ Migración detectada: posId cambió de ${result.previousPosId ?? 'N/A'} → ${result.newPosId}. ${result.affectedTerminalsNotified} terminal(es) notificada(s).`
        : `Credenciales rotadas exitosamente. ${result.affectedTerminalsNotified} terminal(es) notificada(s).`,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * POST /api/v1/dashboard/superadmin/merchant-accounts/full-setup-angelpay
 * One-shot AngelPay account setup: login + merchant + slot + terminals + cost +
 * pricing + settlement, all in one DB transaction (all-or-nothing).
 */
export async function fullSetupAngelPayMerchant(req: Request, res: Response, next: NextFunction) {
  try {
    const parsed = fullSetupAngelPaySchema.safeParse(req.body)
    if (!parsed.success) {
      const first = parsed.error.issues[0]
      throw new BadRequestError(first?.message || 'Datos inválidos')
    }

    const createdBy = req.authContext?.userId
    const result = await fullSetupAngelPayMerchantService(parsed.data, createdBy)

    await logAction({
      staffId: req.authContext?.userId ?? null,
      venueId: parsed.data.venueId,
      action: 'MERCHANT_ACCOUNT_PROVISIONED_ANGELPAY',
      entity: 'MerchantAccount',
      entityId: result.merchantAccountId,
      data: {
        venueId: parsed.data.venueId,
        accountType: parsed.data.slot.accountType,
        loginMode: parsed.data.login.mode,
        merchantMode: parsed.data.merchant.mode,
        webhookRegistered: result.webhookRegistered,
        positionChanges: result.positionChanges,
      },
      ipAddress: ipDelCliente(req),
      userAgent: req.headers?.['user-agent'],
    })

    res.status(201).json({
      success: true,
      data: result,
      message: 'Cuenta AngelPay configurada exitosamente',
    })
  } catch (error) {
    next(error)
  }
}

/**
 * POST /api/v1/superadmin/merchant-accounts/:id/angelpay/webhook
 * Da de alta el aviso del banco (webhook de AngelPay) de una cuenta SIN secreto, con la llave de API de esa cuenta. Si ya tiene secreto
 * contesta `alreadyRegistered: true` sin llamar a nadie. El rechazo de la llave por AngelPay es 422, nunca 401: el 401 es de la sesión
 * del operador. La llave se usa sólo en esta petición: ni se guarda ni se devuelve.
 */
export async function registerAngelPayWebhook(req: Request, res: Response, next: NextFunction) {
  try {
    const parsed = registerAngelPayWebhookSchema.safeParse({ ...req.body, id: req.params.id })
    if (!parsed.success) {
      const first = parsed.error.issues[0]
      throw new BadRequestError(first?.message || 'Datos inválidos')
    }

    const { id, apiKey, environment } = parsed.data
    const { alreadyRegistered } = await registrarAvisoAngelPay({
      merchantAccountId: id,
      apiKey,
      environment,
      actor: { staffId: req.authContext?.userId, ipAddress: ipDelCliente(req), userAgent: req.headers?.['user-agent'] },
    })

    res.status(200).json({ success: true, data: { merchantAccountId: id, webhookRegistered: true, alreadyRegistered } })
  } catch (error) {
    next(error)
  }
}

const verifyAngelPayApiKeySchema = z.object({
  apiKey: z.string().min(1),
  environment: z.enum(['QA', 'PROD']),
})

/**
 * POST /api/v1/superadmin/merchant-accounts/verify-apikey
 * Validates an AngelPay apiKey against AngelPay's integrations-api
 * (POST /auth/token) and returns the merchant_id it resolves to. Powers the
 * "Verificar" button in superadmin when setting up an AngelPay merchant via
 * apiKey — called BEFORE the merchant is created, so there's no
 * MerchantAccount row yet to look anything up against.
 *
 * Response shapes are intentionally flat (no {success,data} envelope):
 *   200 { merchantId }
 *   401 { error: 'apiKey inválida o de otro ambiente' }   (AngelPay 401/422)
 *   502 { error: 'No se pudo verificar la apiKey con AngelPay' }  (network/timeout/unexpected upstream status)
 */
export async function verifyAngelPayApiKey(req: Request, res: Response, next: NextFunction) {
  try {
    const parsed = verifyAngelPayApiKeySchema.safeParse(req.body)
    if (!parsed.success) {
      const first = parsed.error.issues[0]
      throw new BadRequestError(first?.message || 'Datos inválidos')
    }

    const { apiKey, environment } = parsed.data
    const { merchantId } = await angelPayIntegrationsApiClient.auth(apiKey, environment)

    res.status(200).json({ merchantId })
  } catch (error) {
    if (error instanceof AngelPayIntegrationsApiError) {
      if (error.status === 401 || error.status === 422) {
        res.status(401).json({ error: 'apiKey inválida o de otro ambiente' })
        return
      }
      // Network/timeout (status undefined) or an unexpected upstream status —
      // never leak `error.body`/`error.message` (may echo request details).
      logger.warn('[AngelPay] verify-apikey upstream error', { status: error.status })
      res.status(502).json({ error: 'No se pudo verificar la apiKey con AngelPay' })
      return
    }
    next(error)
  }
}
