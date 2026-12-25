import { NextFunction, Request, Response } from 'express'

import { Prisma } from '@prisma/client'
import { getEffectivePaymentConfig } from '@/services/organization-payment-config.service'
import { computeOverrides, getOrgDefaultsForTerminal } from '@/services/dashboard/tpv.dashboard.service'
import { isProviderCompatibleWithBrand } from '@/lib/providerDeviceCompatibility'
import { decryptCredentials } from '@/services/superadmin/merchantAccount.service'
import { getAngelPayUserAccountForTerminal, getAngelPayUserAccountsForTerminal } from '@/services/superadmin/angelpayUserAccount.service'
import { VenuePlanInfo, getVenuePlanInfo } from '@/services/access/basePlan.service'
import { isCashReconciliationEnabled } from '@/services/access/cashReconciliationAccess.service'
import { moduleService, MODULE_CODES } from '@/services/modules/module.service'
import { orderAngelPayAccountsForTerminal, orderMerchantsBySlot } from '@/services/tpv/angelpayPrimaryAccount'
import { veredictoPuerta } from '@/services/tpv/command-credential.service'
import prisma from '@/utils/prismaClient'
import { sdkPropioEncendido } from '@/config/sdkPropio'
import { sinLlaveReservada } from '@/lib/llaveReservadaSdkPropio'
import logger from '../../config/logger'
import { NotFoundError, UnauthorizedError } from '../../errors/AppError'

/**
 * Terminal TPV Controller
 *
 * REST API endpoints for terminal configuration and merchant assignment retrieval.
 * Used by Android TPV app to fetch dynamic configuration on startup.
 */

/**
 * TPV Settings interface - Per-terminal configuration for payment flow
 */
interface TpvSettings {
  showReviewScreen: boolean
  showTipScreen: boolean
  showReceiptScreen: boolean
  defaultTipPercentage: number | null
  tipSuggestions: number[]
  requirePinLogin: boolean
  // Step 4: Sale Verification (for retail/telecomunicaciones venues)
  showVerificationScreen: boolean
  requireVerificationPhoto: boolean
  requireVerificationBarcode: boolean
  // Venue-level settings (from VenueSettings)
  enableShifts: boolean
  // Venue-level "cambaceo" flag (from VenueSettings): TPV emits hourly promoter
  // location pings 11:00–18:00 venue-local when true. Additive, default false.
  trackPromoterLocation: boolean
  // Venue-local capture window for the pings above (start inclusive, end exclusive,
  // 0/24 = 24h). Configurable from the org dashboard; the TPV self-gates by these
  // hours using its own clock — the server keeps accepting pings at any hour.
  promoterLocationStartHour: number
  promoterLocationEndHour: number
  // Clock-in/out photo verification (anti-fraud, per-terminal settings from Terminal.config)
  requireClockInPhoto: boolean
  requireClockOutPhoto: boolean
  // Additional attendance evidence photos
  requireFacadePhoto: boolean // Panoramic store front photo at clock-in
  requireDepositPhoto: boolean // Bank deposit voucher photo at clock-out
  requireClockInToLogin: boolean
  // Kiosk Mode (self-service terminal mode)
  kioskModeEnabled: boolean
  kioskDefaultMerchantId: string | null
  // Home screen button visibility (controlled from dashboard)
  showQuickPayment: boolean // Show "Pago rápido" button on home screen
  showOrderManagement: boolean // Show "Órdenes" button on home screen
  showMessages: boolean // Show "Mensajes" button on home screen
  showTrainings: boolean // Show "Entrenamientos" button on home screen
  showCheckout: boolean // Show "Cobro" button on home screen
  // Crypto payment option (B4Bit integration)
  showCryptoOption: boolean
  // Cellular Failover (experimental — ConnectionViewModel reads these exact names)
  cellularFailoverMode: 'OFF' | 'MANUAL_TOGGLE' | 'AUTO_SHADOW' | 'AUTO_ENFORCED'
  cellularFailoverBadReadingsThreshold: number
  cellularFailoverCooldownSeconds: number
  cellularFailoverMinCellHoldSeconds: number
  // La libreta (write-ahead payment ledger) — OFF by default, canary per venue
  paymentLedgerMode: 'OFF' | 'SHADOW' | 'ACTIVE'
  // Card payment server-decoupling kill-switch.
  // true (default) = require api.avoqado.io reachable before allowing a card charge (legacy behavior).
  // false = allow the (always-online-to-Momentum) charge even when our backend heartbeat is down;
  //         recording falls to the TPV offline queue. Scoped on-device to orderId == null.
  requireAvoqadoServerForCardPayment: boolean
}

/**
 * Default TPV settings - Applied when no custom settings exist
 */
const DEFAULT_TPV_SETTINGS: TpvSettings = {
  showReviewScreen: true,
  showTipScreen: true,
  showReceiptScreen: true,
  defaultTipPercentage: null,
  tipSuggestions: [10, 15, 20],
  requirePinLogin: false,
  // Step 4: Verification disabled by default (only for retail/telecomunicaciones)
  showVerificationScreen: false,
  requireVerificationPhoto: false,
  requireVerificationBarcode: false,
  // Shift system enabled by default (can be disabled per-venue)
  enableShifts: true,
  // Cambaceo promoter tracking off by default (venue must opt in)
  trackPromoterLocation: false,
  // Default capture window (venue-local hours), matches VenueSettings schema defaults
  promoterLocationStartHour: 11,
  promoterLocationEndHour: 18,
  // Clock-in/out photo disabled by default (anti-fraud feature, per-terminal)
  requireClockInPhoto: false,
  requireClockOutPhoto: false,
  // Additional attendance evidence photos disabled by default
  requireFacadePhoto: false,
  requireDepositPhoto: false,
  requireClockInToLogin: false,
  // Kiosk Mode disabled by default
  kioskModeEnabled: false,
  kioskDefaultMerchantId: null,
  // Home screen buttons enabled by default
  showQuickPayment: true,
  // "Órdenes" hidden by default — order management is restaurant-oriented and off
  // for the retail/appointment-services ICP; a venue that needs it opts in explicitly.
  showOrderManagement: false,
  showMessages: true,
  showTrainings: true,
  showCheckout: true,
  // Crypto payment disabled by default
  showCryptoOption: false,
  // Cellular Failover — safe defaults: OFF, threshold 3, cooldown 60s, hold 120s
  cellularFailoverMode: 'OFF',
  cellularFailoverBadReadingsThreshold: 3,
  cellularFailoverCooldownSeconds: 60,
  cellularFailoverMinCellHoldSeconds: 120,
  // La libreta (write-ahead payment ledger) — SHADOW por default. Observacional
  // (runCatching — no altera el flujo del cobro), validada en device 2.7.1 (máquina de
  // estados + migración + crash-en-ventana-Mindform), y REVERSIBLE al instante (flip a OFF).
  // Terminales pre-2.7.1 ignoran el campo y la activan al actualizar; OFF explícito por venue la apaga.
  paymentLedgerMode: 'SHADOW',
  // Card auth requires our backend by default (legacy behavior — no change until flipped per-venue).
  requireAvoqadoServerForCardPayment: true,
}

/**
 * Extract TPV settings from terminal config JSON
 * Merges saved settings with defaults for missing fields
 */
function getTpvSettingsFromConfig(config: unknown): TpvSettings {
  // This server-owned entitlement must never be read from mutable terminal JSON. Older or
  // concurrent writers may have persisted it before the contract was hardened, so strip it
  // defensively instead of allowing the spread to leak it into `tpvSettings`.
  // `inHouseSdkEnabled` is reserved the same way: it only travels at the root of /config, from the column + the brake.
  const {
    cashReconciliationEnabled: _ignoredServerOwnedFlag,
    inHouseSdkEnabled: _llaveReservada,
    ...savedSettings
  } = (config as any)?.settings || {}
  return {
    ...DEFAULT_TPV_SETTINGS,
    ...savedSettings,
  }
}

/**
 * GET /api/v1/tpv/terminals/:serialNumber/config
 * Fetch terminal configuration with assigned merchant accounts
 *
 * **Business Use Case:**
 * Android TPV app calls this endpoint on startup to dynamically fetch:
 * - Terminal configuration (brand, model, serial)
 * - Assigned merchant accounts (for multi-merchant support)
 * - Blumon credentials for each merchant account
 *
 * **Flow:**
 * ```
 * Android App Startup
 *   ↓
 * GET /tpv/terminals/2841548417/config
 *   ↓
 * Backend returns terminal + merchant accounts
 *   ↓
 * Android stores in TerminalConfig object
 *   ↓
 * User can switch between merchants in payment screen
 * ```
 *
 * **Response:**
 * ```json
 * {
 *   "success": true,
 *   "data": {
 *     "terminal": {
 *       "id": "term_xxxxx",
 *       "serialNumber": "2841548417",
 *       "brand": "PAX",
 *       "model": "A910S",
 *       "status": "ACTIVE",
 *       "venueId": "venue_xxxxx",
 *       "venue": {
 *         "id": "venue_xxxxx",
 *         "name": "Restaurant Name"
 *       }
 *     },
 *     "merchantAccounts": [
 *       {
 *         "id": "ma_xxxxx",
 *         "displayName": "Main Account",
 *         "serialNumber": "2841548417",
 *         "posId": "376",
 *         "environment": "SANDBOX",
 *         "credentials": {...}
 *       }
 *     ],
 *     "tpvSettings": {
 *       "showReviewScreen": true,
 *       "showTipScreen": true,
 *       "showReceiptScreen": true,
 *       "defaultTipPercentage": null,
 *       "tipSuggestions": [15, 18, 20, 25],
 *       "requirePinLogin": false
 *     }
 *   }
 * }
 * ```
 *
 * **Security:**
 * - No authentication required (terminal needs config before login)
 * - Credentials are encrypted in database
 * - Only returns merchant accounts explicitly assigned to this terminal
 *
 * @param req.params.serialNumber - Terminal serial number (e.g., "2841548417")
 */
export async function getTerminalConfig(req: Request, res: Response, next: NextFunction) {
  try {
    const { serialNumber } = req.params

    logger.info('[Terminal Config] Fetching config for terminal', {
      serialNumber,
    })

    // Step 1: Find terminal by serial number
    const terminal = await prisma.terminal.findFirst({
      where: {
        serialNumber: serialNumber,
      },
      include: {
        venue: {
          select: {
            id: true,
            name: true,
            type: true,
            timezone: true,
          },
        },
      },
      omit: { commandTokenHash: false },
    })

    if (!terminal) {
      throw new NotFoundError(`Terminal not found with serial number: ${serialNumber}`)
    }

    logger.debug('[Terminal Config] Terminal found', {
      terminalId: terminal.id,
      serialNumber: terminal.serialNumber,
      venueId: terminal.venueId,
      assignedMerchantCount: terminal.assignedMerchantIds.length,
    })

    // Step 2: Fetch merchant accounts — use assignedMerchantIds if populated,
    // otherwise fall back to effective payment config (org→venue inheritance)
    const merchantSelect = {
      id: true,
      displayName: true,
      active: true,
      blumonSerialNumber: true,
      blumonPosId: true,
      blumonEnvironment: true,
      blumonMerchantId: true,
      credentialsEncrypted: true,
      providerConfig: true,
      // Task 13 / spec §6.4 — DTO extension (additive)
      externalMerchantId: true,
      angelpayAffiliation: true,
      angelpayMerchantName: true,
      // Multi-AngelPay per venue (2026-05-18) — links merchant to the
      // AngelPay user account it was discovered under. TPV uses this to
      // call `switchAccount(accountId)` when the cashier picks a merchant
      // owned by a different AngelPay login than the SDK currently has
      // authenticated. Null for legacy/un-backfilled rows.
      angelpayUserAccountId: true,
      // Eager-load the email so the TPV picker can disambiguate when two
      // MerchantAccount rows share the same `externalMerchantId` because two
      // AngelPayUserAccounts can both route to the same physical merchant
      // (e.g. ventas@avoqado.io + contacto@avoqado.io both have merchant 61
      // — without the email suffix the picker would show "Avoqado" twice
      // identically and the cashier couldn't tell which account they're
      // routing through). Multi-AngelPay accounts per venue (2026-05-19).
      angelpayUserAccount: { select: { email: true } },
      provider: { select: { code: true } }, // Include provider code for multi-processor routing
    }

    let merchantAccounts: any[]

    // The slot list the merchants came from, in the OPERATOR'S order. `findMany`
    // with `id IN (...)` returns rows in whatever order Postgres likes, and on a
    // NEXGO that order decides which AngelPay login the terminal authenticates
    // with (see `orderMerchantsBySlot`). Restored below for NEXGO only: on
    // PAX/Blumon every merchant carries its own credentials, the order is
    // cosmetic, and that contract is left byte-for-byte as it was.
    let merchantSlotOrder: string[] = []

    if (terminal.assignedMerchantIds.length > 0) {
      // Terminal has explicit assignments — use them (managed by wizard reconciliation)
      merchantAccounts = await prisma.merchantAccount.findMany({
        where: {
          id: { in: terminal.assignedMerchantIds },
          active: true,
        },
        select: merchantSelect,
      })
      merchantSlotOrder = terminal.assignedMerchantIds
    } else {
      // No explicit assignments — fall back to venue/org inheritance
      const effective = await getEffectivePaymentConfig(terminal.venueId)
      if (effective) {
        const { config } = effective
        const accountIds = [config.primaryAccount?.id, config.secondaryAccount?.id, config.tertiaryAccount?.id].filter(Boolean) as string[]

        merchantAccounts =
          accountIds.length > 0
            ? await prisma.merchantAccount.findMany({
                where: { id: { in: accountIds }, active: true },
                select: merchantSelect,
              })
            : []
        merchantSlotOrder = accountIds

        logger.info('[Terminal Config] Used inheritance fallback for merchant accounts', {
          terminalId: terminal.id,
          venueId: terminal.venueId,
          source: effective.source,
          resolvedCount: merchantAccounts.length,
        })
      } else {
        merchantAccounts = []
        logger.warn('[Terminal Config] No merchant accounts: terminal has no assignments and no payment config', {
          terminalId: terminal.id,
          venueId: terminal.venueId,
        })
      }
    }

    logger.debug('[Terminal Config] Merchant accounts fetched', {
      count: merchantAccounts.length,
      accounts: merchantAccounts.map((ma: any) => ({
        id: ma.id,
        displayName: ma.displayName,
        blumonSerialNumber: ma.blumonSerialNumber,
      })),
    })

    // Task 13 / spec §4.4 — validation point #4 (runtime gate / defense in depth).
    // Filter merchants[] to only providers compatible with terminal.brand. Even if
    // validation points #1–#3 were bypassed by legacy/imported data, the TPV must
    // never receive a merchant assignment its hardware cannot route.
    if (terminal.brand === 'NEXGO' && merchantSlotOrder.length > 0) {
      merchantAccounts = orderMerchantsBySlot(merchantAccounts, merchantSlotOrder)
    }

    const compatibleMerchants = merchantAccounts.filter((ma: any) =>
      isProviderCompatibleWithBrand(ma.provider?.code || 'BLUMON', terminal.brand),
    )

    if (compatibleMerchants.length !== merchantAccounts.length) {
      logger.warn('[Terminal Config] Filtered incompatible merchants for terminal brand', {
        terminalId: terminal.id,
        brand: terminal.brand,
        beforeCount: merchantAccounts.length,
        afterCount: compatibleMerchants.length,
        droppedIds: merchantAccounts
          .filter((ma: any) => !compatibleMerchants.find((c: any) => c.id === ma.id))
          .map((ma: any) => ({ id: ma.id, provider: ma.provider?.code })),
      })
    }

    // Multi-AngelPay accounts per venue (2026-05-19): when two MerchantAccount
    // rows share the same `externalMerchantId` (because the same AngelPay
    // merchant is exposed under multiple AngelPay logins), the TPV picker
    // would render identical "Avoqado" buttons and the cashier couldn't tell
    // them apart. Detect dupes here and append the AngelPay account email to
    // the `displayName` ONLY for the dupes — single-account rows keep their
    // clean label. Counts based on `externalMerchantId` so Blumon rows
    // (which have unique externalMerchantIds per affiliation) are never
    // suffixed.
    const externalIdCounts = compatibleMerchants.reduce((acc: Record<string, number>, ma: any) => {
      const key = ma.externalMerchantId ?? ''
      acc[key] = (acc[key] || 0) + 1
      return acc
    }, {})

    // Step 3: Transform merchant accounts for Android response (spec §6.4 — additive DTO)
    const transformedMerchants = compatibleMerchants.map((ma: any) => {
      const accountEmail = ma.angelpayUserAccount?.email as string | undefined
      const needsDisambiguation =
        ma.provider?.code === 'ANGELPAY' && accountEmail && (externalIdCounts[ma.externalMerchantId ?? ''] || 0) > 1
      const displayName = needsDisambiguation ? `${ma.displayName} (${accountEmail})` : ma.displayName

      return {
        id: ma.id,
        displayName,
        providerCode: ma.provider?.code || 'BLUMON', // BLUMON, ANGELPAY, MENTA, etc.
        serialNumber: ma.blumonSerialNumber,
        posId: ma.blumonPosId,
        environment: ma.blumonEnvironment,
        merchantId: ma.blumonMerchantId,
        credentials: ma.credentialsEncrypted, // Encrypted - Android will decrypt
        providerConfig: ma.providerConfig,
        // Task 13 / spec §6.4 — additive fields for AngelPay + provider-agnostic UI
        externalMerchantId: ma.externalMerchantId,
        isActive: ma.active,
        angelpayAffiliation: ma.angelpayAffiliation,
        angelpayMerchantName: ma.angelpayMerchantName,
        // Multi-AngelPay per venue (2026-05-18). Lets the TPV switch to the
        // correct AngelPay user account when this merchant is selected.
        angelpayUserAccountId: ma.angelpayUserAccountId ?? null,
      }
    })

    // Step 4: Extract TPV settings from terminal config
    const terminalTpvSettings = getTpvSettingsFromConfig(terminal.config)

    // Step 5: Fetch venue-level settings from VenueSettings (only enableShifts is venue-level),
    // in parallel with the venue's plan-tier info (additive `plan` field — the TPV gates UI by
    // plan: REFERRAL_PROGRAM / PROMOTIONS / ADVANCED_REPORTS / SERIALIZED_INVENTORY teasers).
    // RESILIENT: a plan-lookup failure must NEVER break terminal config fetch — log it and
    // return the config WITHOUT the plan field (the TPV fails open and behaves as today).
    const [venueSettings, plan, cashReconciliationEnabled] = await Promise.all([
      prisma.venueSettings.findUnique({
        where: { venueId: terminal.venueId },
        select: {
          enableShifts: true,
          trackPromoterLocation: true,
          promoterLocationStartHour: true,
          promoterLocationEndHour: true,
        },
      }),
      getVenuePlanInfo(terminal.venueId).catch((error): VenuePlanInfo | undefined => {
        logger.error('Failed to resolve plan info for terminal config — returning config without plan', {
          venueId: terminal.venueId,
          serialNumber: terminal.serialNumber,
          error,
        })
        return undefined
      }),
      isCashReconciliationEnabled(terminal.venueId),
    ])

    // Cambaceo: per-terminal override (Terminal.configOverrides.trackPromoterLocation) takes
    // precedence over the venue-level flag — tri-state: absent = inherit venue flag,
    // true/false = this terminal always/never tracks regardless of the venue setting.
    const terminalOverrides = (terminal.configOverrides as Record<string, any> | null) || {}

    // Merge terminal settings with venue-level settings
    // Note: requireClockInPhoto/requireClockOutPhoto are terminal-level settings (from Terminal.config)
    const tpvSettings: TpvSettings = {
      ...terminalTpvSettings,
      enableShifts: venueSettings?.enableShifts ?? DEFAULT_TPV_SETTINGS.enableShifts,
      // Cambaceo: per-terminal override wins; otherwise venue-level opt-in for hourly promoter
      // location pings; otherwise the global default.
      trackPromoterLocation:
        typeof terminalOverrides.trackPromoterLocation === 'boolean'
          ? terminalOverrides.trackPromoterLocation
          : (venueSettings?.trackPromoterLocation ?? DEFAULT_TPV_SETTINGS.trackPromoterLocation),
      // Capture window is venue-level only (no per-terminal override today).
      promoterLocationStartHour: venueSettings?.promoterLocationStartHour ?? 11,
      promoterLocationEndHour: venueSettings?.promoterLocationEndHour ?? 18,
      // Card payment server-decoupling kill-switch: PER-TERMINAL (Terminal.config.settings),
      // default true (legacy). getTpvSettingsFromConfig already merges saved settings over
      // DEFAULT_TPV_SETTINGS, so this is the terminal's configured value when present, else true.
      requireAvoqadoServerForCardPayment: terminalTpvSettings.requireAvoqadoServerForCardPayment,
      // requireClockInPhoto and requireClockOutPhoto come from terminalTpvSettings (Terminal.config).
      // 🔴 NO se le suma la «Foto de entrada» del negocio (VenueSettings.requireClockInPhoto, que manda en el POS): la TPV
      // devuelve TODOS sus ajustes al guardar uno, y un valor heredado se pegaba a la terminal o la apagaba (Codex r1 #1 y
      // r2 #1-#2, 15-nov). La terminal sigue con su propio ajuste, que se cambia en su configuración.
      // 🔴 «Órdenes» es legacy (founder, 25-sep, 20-oct y 20-nov, D34: «para ordering se usa Mesas y Cobrar»). Se apaga
      // SIEMPRE aquí, aunque la terminal la tenga guardada prendida, para que también la pierdan las TPV viejas. El campo
      // viaja siempre: una TPV que no lo recibe lo toma como prendido (TpvSettingsDto `showOrderManagement ?: true`).
      showOrderManagement: false,
    }

    // Serialized-inventory venues operate without shifts (SIM kiosks have no cash-drawer
    // reconciliation). Force shifts OFF when the module is active, regardless of VenueSettings.
    const serializedInventoryActive = await moduleService.isModuleEnabled(terminal.venueId, MODULE_CODES.SERIALIZED_INVENTORY)
    if (serializedInventoryActive) {
      tpvSettings.enableShifts = false
      // SIM kiosks sell exclusively through the "Vender" (serialized sale) flow.
      // The generic restaurant/retail entry points (Pago rápido, Cobrar, Órdenes)
      // must NEVER appear here — they let an operator create empty $0 orders with
      // no SIM, polluting the org "Ventas" list. Defense-in-depth: even if the
      // TPV's simplified-mode gating doesn't kick in (e.g. module config not yet
      // loaded at home-screen render), forcing these OFF server-side guarantees
      // the buttons never show on a serialized-inventory venue.
      tpvSettings.showCheckout = false
      tpvSettings.showQuickPayment = false
      tpvSettings.showOrderManagement = false
    }

    // Task 13 / spec §4.5 + §4.5b — angelpayAuth payload.
    // ONLY emitted when terminal.brand === 'NEXGO' AND the venue has an ACTIVE
    // AngelPayUserAccount. PIN is decrypted server-side and travels over TLS
    // only to a terminal-token-authenticated endpoint. The TPV must never
    // persist or log the plaintext PIN (see spec §4.5b PIN handling rules).
    //
    // Multi-account (2026-05-18): we now ALSO emit `angelpayAccounts` (list)
    // with EVERY ACTIVE account so the TPV can `switchAccount(accountId)` when
    // the cashier picks a merchant owned by a different login than the SDK
    // currently has authenticated. The single `angelpayAuth` field is preserved
    // for backward compat — populated with the FIRST account.
    type AngelPayAuthPayload = {
      accountId: string
      email: string
      pin: string
      environment: string
    }
    let angelpayAuth: AngelPayAuthPayload | null = null
    let angelpayAccounts: AngelPayAuthPayload[] = []

    if (terminal.brand === 'NEXGO') {
      try {
        const accounts = await getAngelPayUserAccountsForTerminal(serialNumber)
        for (const account of accounts) {
          // Plaintext `pin` is the source of truth; fall back to decrypting the
          // legacy `pinEncrypted` for rows created before the plaintext switch.
          if (account.status === 'ACTIVE' && (account.pin || account.pinEncrypted)) {
            const payload: AngelPayAuthPayload = {
              accountId: account.id,
              email: account.email,
              pin: account.pin ?? (decryptCredentials(account.pinEncrypted) as string),
              environment: account.environment,
            }
            angelpayAccounts.push(payload)
          } else {
            logger.info('[Terminal Config] Skipping non-ACTIVE AngelPay account in payload', {
              terminalId: terminal.id,
              accountId: account.id,
              status: account.status,
            })
          }
        }
        // 🔴 The primary credential must follow THIS TERMINAL'S assigned
        // merchant — not the venue's oldest AngelPay account.
        //
        // `getAngelPayUserAccountsForTerminal` returns every ACTIVE account of
        // the venue ordered by createdAt asc, and we used to hand index 0 over
        // as `angelpayAuth`. In a venue with a single AngelPay login that is
        // always right. With TWO logins it silently hands the terminal the
        // WRONG identity: the SDK authenticates as account A, exposes only
        // account A's merchants, and the terminal's assigned merchant (owned by
        // account B) never intersects it — so `AngelPayConfigValidator` hard-
        // blocks EVERY charge with "Sin merchants válidos compartidos".
        // Measured in prod 2026-08-29 on AVQD-N860W173080 (venue Alberto
        // Dominguez) and on both of Amaena's NEXGO terminals, where the same
        // mismatch instead let charges land on the WRONG merchant.
        //
        // This only REORDERS — every account stays in `angelpayAccounts`, so
        // `switchAccount()` can still reach any of them. Venues with one
        // account (all but two in prod) reorder a single-element list and are
        // bit-for-bit unaffected, as are terminals whose assigned merchant
        // carries no `angelpayUserAccountId` (legacy rows).
        angelpayAccounts = orderAngelPayAccountsForTerminal(angelpayAccounts, transformedMerchants)

        // Single-account backward-compat field: the terminal's own account
        // leads the list (see above), so index 0 is the right primary. Falls
        // back to the legacy single-account helper only if the multi-account
        // list is empty AND the legacy helper finds a row (shouldn't happen —
        // the multi-account helper supersedes — but keeps the contract stable).
        if (angelpayAccounts.length > 0) {
          angelpayAuth = angelpayAccounts[0]
          logger.info('[Terminal Config] Attached angelpayAuth payload(s)', {
            terminalId: terminal.id,
            accountCount: angelpayAccounts.length,
            primaryAccountId: angelpayAuth.accountId,
            environment: angelpayAuth.environment,
          })
        } else {
          // Fallback to legacy single-fetch path in case multi-fetch returns
          // nothing but the legacy fetch still finds something (defensive).
          const legacyAccount = await getAngelPayUserAccountForTerminal(serialNumber)
          if (legacyAccount && legacyAccount.status === 'ACTIVE' && (legacyAccount.pin || legacyAccount.pinEncrypted)) {
            angelpayAuth = {
              accountId: legacyAccount.id,
              email: legacyAccount.email,
              pin: legacyAccount.pin ?? (decryptCredentials(legacyAccount.pinEncrypted) as string),
              environment: legacyAccount.environment,
            }
            angelpayAccounts = [angelpayAuth]
          }
        }
      } catch (err) {
        // Never break terminal config fetch on AngelPay payload failure — the
        // TPV will simply lack credentials and fall back to its existing error
        // surface. Logged for ops investigation.
        logger.error('[Terminal Config] Failed to build angelpayAuth payload', {
          terminalId: terminal.id,
          serialNumber: terminal.serialNumber,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }

    // D32 etapa 1 (sombra): anota si la puerta HABRÍA negado por no traer la llave del aparato. No niega ni cambia la
    // respuesta; nunca escribe la llave ni su hash. La versión es sólo para medir (se falsifica), nunca para decidir.
    // Los encabezados de versión son texto libre del cliente: sólo se anotan si tienen la forma que manda la TPV (Codex r5).
    const headers = req.headers ?? {}
    const acotado = (valor: unknown, forma: RegExp) => (typeof valor === 'string' && forma.test(valor) ? valor : undefined)
    const puerta = veredictoPuerta(terminal.commandTokenHash, headers['x-tpv-command-token'])
    logger.info('[Terminal Config] Successfully fetched config', {
      terminalId: terminal.id,
      serialNumber: terminal.serialNumber,
      merchantCount: transformedMerchants.length,
      angelpayAuthAttached: angelpayAuth !== null,
      angelpayAccountsCount: angelpayAccounts.length,
      tpvSettings,
      puertaVeredicto: puerta.veredicto,
      puertaHabriaNegado: puerta.habriaNegado,
      puertaLlaveSinAlta: puerta.llaveSinAlta,
      appVersionCode: acotado(headers['x-app-version-code'], /^\d{1,9}$/),
      appVersionName: acotado(headers['x-app-version-name'], /^[\w.+-]{1,32}$/),
      tpvProcessor: acotado(headers['x-tpv-processor'], /^(PAX|NEXGO)$/),
      terminalBrand: terminal.brand,
    })

    res.status(200).json({
      success: true,
      data: {
        terminal: {
          id: terminal.id,
          serialNumber: terminal.serialNumber,
          brand: terminal.brand,
          model: terminal.model,
          status: terminal.status,
          venueId: terminal.venueId,
          venue: terminal.venue,
        },
        merchantAccounts: transformedMerchants,
        tpvSettings, // Per-terminal payment flow configuration
        // Server-owned effective gate (paid Feature AND explicit venue opt-in). Kept outside
        // mutable `tpvSettings` so a device settings echo can never grant itself access.
        cashReconciliationEnabled,
        // SDK propio (fase 3): sólo con el apagador de ESTA terminal y el freno general; si no, la llave ni viaja (las TPV
        // viejas ven lo de siempre). Nunca sale del JSON del aparato: getTpvSettingsFromConfig la quita.
        ...(terminal.inHouseSdkEnabled && sdkPropioEncendido() ? { inHouseSdkEnabled: true } : {}),
        angelpayAuth, // Task 13 / spec §4.5 — optional single-account back-compat; null unless terminal is NEXGO with ACTIVE account
        // Multi-account (2026-05-18) — full list of ACTIVE AngelPay user accounts
        // for the venue. Always present (possibly empty []) when the terminal
        // is NEXGO; omitted entirely on non-NEXGO terminals.
        angelpayAccounts: terminal.brand === 'NEXGO' ? angelpayAccounts : undefined,
        // Plan-tier gating (2026-06) — ADDITIVE and OPTIONAL (omitted when the lookup
        // failed): { tier, grandfathered, exempt }. Old TPV versions ignore it; new
        // ones gate UI by plan and fail open when absent. Existing fields must never
        // be removed/renamed (old app versions depend on them).
        ...(plan ? { plan } : {}),
      },
    })
  } catch (error) {
    next(error)
  }
}

/**
 * PUT /api/v1/tpv/terminals/:serialNumber/settings
 * Update TPV settings for a specific terminal
 *
 * **Business Use Case:**
 * Android TPV app calls this endpoint to update payment flow settings.
 * Each terminal can have individual settings (different from other terminals in the same venue).
 *
 * **Request Body:**
 * ```json
 * {
 *   "showReviewScreen": true,
 *   "showTipScreen": false,
 *   "showReceiptScreen": true,
 *   "defaultTipPercentage": 15,
 *   "tipSuggestions": [15, 18, 20, 25],
 *   "requirePinLogin": false
 * }
 * ```
 *
 * **Response:**
 * ```json
 * {
 *   "success": true,
 *   "data": {
 *     "showReviewScreen": true,
 *     "showTipScreen": false,
 *     ...
 *   }
 * }
 * ```
 *
 * **Security:**
 * - Requires TPV JWT authentication
 * - Only updates settings for the specified terminal, and ONLY inside the session's venue
 *
 * @param req.params.serialNumber - Terminal serial number
 * @param req.body - Partial TpvSettings to update
 */
export async function updateTpvSettings(req: Request, res: Response, next: NextFunction) {
  try {
    const { serialNumber } = req.params
    const settingsUpdate = req.body

    // 🔴 La ruta sólo exige sesión, sin permiso: la terminal se busca DENTRO del venue de esa
    // sesión. Antes se buscaba en toda la base y una sesión del negocio A cambiaba los ajustes de
    // cobro —y el `enableShifts`— del negocio B sabiendo sólo la serie (IDOR, 2026-09-16). La
    // terminal manda su propia serie y su sesión es del venue donde está asignada.
    const sessionVenueId = req.authContext?.venueId
    if (!sessionVenueId) {
      throw new UnauthorizedError('Sesión requerida')
    }

    logger.info('[TPV Settings] Updating settings for terminal', {
      serialNumber,
      settingsUpdate,
    })

    // Step 1: Find terminal by serial number (include venue → org for cascade)
    const terminal = await prisma.terminal.findFirst({
      where: { serialNumber, venueId: sessionVenueId },
      select: { id: true, config: true, configOverrides: true, venueId: true, venue: { select: { organizationId: true } } },
    })

    if (!terminal) {
      throw new NotFoundError(`Terminal not found with serial number: ${serialNumber}`)
    }

    // Step 2: Get org defaults for cascade comparison
    const orgDefaults = await getOrgDefaultsForTerminal(terminal.venue.organizationId)
    const baseSettings = { ...DEFAULT_TPV_SETTINGS, ...orgDefaults }

    // Step 3: Get current settings and merge with update.
    // trackPromoterLocation is a tri-state PER-TERMINAL override that lives ONLY in
    // Terminal.configOverrides (set from the dashboard) — the DEVICE never controls it.
    // The TPV only ever receives the resolved value from getTerminalConfig and may echo it
    // back here; if we let it enter newSettings/computeOverrides, the diff would either
    // wipe the explicit override or bake a wrong one in. Strip it from the incoming body
    // AND (defensively) from anything stored in config.settings.
    const {
      trackPromoterLocation: _ignoredFromDevice,
      cashReconciliationEnabled: _ignoredCashFlagFromDevice,
      ...deviceSettingsUpdate
    } = sinLlaveReservada(settingsUpdate) // SDK propio: llave RESERVADA (sólo viaja en la raíz de /config). El eco no se guarda.
    const existingConfig = (terminal.config as any) || {}
    const {
      trackPromoterLocation: _ignoredFromStored,
      cashReconciliationEnabled: _ignoredCashFlagFromStored,
      ...storedSettings
    } = sinLlaveReservada(existingConfig.settings || {})
    const currentSettings = { ...DEFAULT_TPV_SETTINGS, ...storedSettings }
    const newSettings: TpvSettings = { ...currentSettings, ...deviceSettingsUpdate }

    // Step 4: Compute overrides (diff vs org defaults)
    const overrides = computeOverrides(newSettings, baseSettings)

    // Step 4b: trackPromoterLocation in configOverrides may ONLY ever be the dashboard-set
    // explicit tri-state value. Drop anything the diff derived for it (DEFAULT_TPV_SETTINGS
    // reintroduces the key into newSettings, so a mismatching org default could bake a bogus
    // override in), then preserve the existing explicit override — the write below
    // FULL-REPLACES configOverrides with the recomputed diff, so without this a device
    // settings push would silently wipe a dashboard-set override.
    delete overrides.trackPromoterLocation
    delete overrides.cashReconciliationEnabled
    const prevOverrides = (terminal.configOverrides as Record<string, any>) || {}
    if (typeof prevOverrides.trackPromoterLocation === 'boolean') {
      overrides.trackPromoterLocation = prevOverrides.trackPromoterLocation
    }

    // Step 5 + 6, en UNA transacción: la terminal y el `enableShifts` de su venue.
    // 🔴 La escritura también va acotada al venue de la sesión (Codex C1, 2026-09-16): si un
    // superadmin mueve la terminal a otro negocio entre la lectura y la escritura, la base rechaza
    // el update (P2025) y el cambio de turnos no llega a aplicarse sobre ningún negocio.
    try {
      await prisma.$transaction(async tx => {
        // Save full merged config.settings (TPV Android compat) + configOverrides (diff only)
        await tx.terminal.update({
          where: { id: terminal.id, venueId: sessionVenueId },
          data: {
            config: { ...existingConfig, settings: newSettings },
            // Una COPIA propia sin la llave reservada: `delete` no quita una propiedad heredada (`__proto__` en el cuerpo).
            configOverrides: Object.keys(overrides).length > 0 ? sinLlaveReservada(overrides) : Prisma.JsonNull,
            updatedAt: new Date(),
          },
        })

        // If enableShifts was passed, update VenueSettings (venue-level setting)
        if (settingsUpdate.enableShifts !== undefined) {
          await tx.venueSettings.upsert({
            where: { venueId: sessionVenueId },
            update: { enableShifts: settingsUpdate.enableShifts },
            create: {
              venueId: sessionVenueId,
              enableShifts: settingsUpdate.enableShifts,
            },
          })
        }
      })
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
        throw new NotFoundError(`Terminal not found with serial number: ${serialNumber}`)
      }
      throw error
    }

    if (settingsUpdate.enableShifts !== undefined) {
      logger.info('[TPV Settings] VenueSettings.enableShifts updated', {
        venueId: sessionVenueId,
        enableShifts: settingsUpdate.enableShifts,
      })
    }

    logger.info('[TPV Settings] Settings updated successfully', {
      serialNumber,
      settings: newSettings,
    })

    res.status(200).json({
      success: true,
      data: newSettings,
    })
  } catch (error) {
    next(error)
  }
}
