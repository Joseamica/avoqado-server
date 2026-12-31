import { registerHybridBillingTools } from './tools/hybridBilling'
import { registerMcpFeedbackTools } from './tools/mcpFeedback'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { ListToolsRequestSchema, type ListToolsResult } from '@modelcontextprotocol/sdk/types.js'
import { guardarListaMcp, listaMcpGuardada, llaveDeListaMcp } from './listaGuardada'
import type { Request, Response } from 'express'
import { emisionDeCadena, verifyMcpToken } from './mcpToken'
import { isActiveSuperAdmin, resolveScope, type McpScope } from './scope'
import logger from '@/config/logger'
import { describeMcpMessage, MCP_HANDSHAKE_METHODS, respondMcpCancelled } from '@/middlewares/mcp-request-guard.middleware'
import { moduleService, MODULE_CODES } from '@/services/modules/module.service'
import { beginWork, isRequestCancelledError, pendingCancellation } from '@/utils/requestCancellation'
import { instrumentTools, recordCancelledToolCall } from './instrument'
import { configureToolCatalog } from './catalog'
import { registerVenueTools } from './tools/venues'
import { registerVenueAdministrationTools } from './tools/venueAdministration'
import { registerSalesTools } from './tools/sales'
import { registerSalesByChannelTools } from './tools/salesByChannel'
import { registerSalesTodayTools } from './tools/salesToday'
import { registerCompareSalesPeriodsTools } from './tools/compareSalesPeriods'
import { registerSalesPerLaborHourTools } from './tools/salesPerLaborHour'
import { registerSettlementReportTools } from './tools/settlementReport'
import { registerOrderTools } from './tools/orders'
import { registerVoidedItemsTools } from './tools/voidedItems'
import { registerTerminalTools } from './tools/terminals'
import { registerReservationDepositTools } from './tools/reservationDeposits'
import { registerReservationTools } from './tools/reservations'
import { registerInventoryTools } from './tools/inventory'
import { registerPurchaseIvaTools } from './tools/purchaseIva'
import { registerRecipeTools } from './tools/recipes'
import { registerSerializedTools } from './tools/serialized'
import { registerProcurementTools } from './tools/procurement'
import { registerCfdiTools } from './tools/cfdi'
import { registerCommissionTools } from './tools/commissions'
import { registerStaffPayTools } from './tools/staffPay'
import { registerSubscriptionTools } from './tools/subscriptions'
import { registerPlanPricesTools } from './tools/planPrices'
import { registerMenuTools } from './tools/menu'
import { registerCatalogInBulkTools } from './tools/catalogInBulk'
import { registerStaffTools } from './tools/staff'
import { registerRhTools } from './tools/rh'
import { registerReviewTools } from './tools/reviews'
import { registerCustomerTools } from './tools/customers'
import { registerImportCustomersTool } from './tools/importCustomers'
import { registerCustomerGroupTools } from './tools/customerGroups'
import { registerCampaignTools } from './tools/campaigns'
import { registerReceiptLayoutTools } from './tools/receiptLayout'
import { registerCustomerDisplayTools } from './tools/customerDisplay'
import { registerServiceCourseTools } from './tools/serviceCourses'
import { registerCreditPackTools } from './tools/creditPacks'
import { registerGiftCardTools } from './tools/giftCards'
import { registerShiftTools } from './tools/shifts'
import { registerShiftOperationTools } from './tools/shiftOperations'
import { registerCryptoOperationTools } from './tools/cryptoOperations'
import { registerDiscountTools } from './tools/discounts'
import { registerExchangeTools } from './tools/exchanges'
import { registerKitchenHistoryTools } from './tools/kitchenHistory'
import { registerStoreCreditTools } from './tools/storeCredit'
import { registerCorteQueCuadraTools } from './tools/corteQueCuadra'
import { registerReviewSettingsTools } from './tools/reviewSettings'
import { registerUpsellTools } from './tools/upsell'
import { registerPromotionTools } from './tools/promotions'
import { registerServiceChargeTools } from './tools/service-charges'
import { registerPaymentTools } from './tools/payments'
import { registerPaymentEffectTools } from './tools/paymentEffects'
import { registerCashMachineTools } from './tools/cash-machine'
import { registerOverviewTools } from './tools/overview'
import { registerTableTools } from './tools/tables'
import { registerFeatureTools } from './tools/features'
import { registerDeliveryChannelProductTools } from './tools/deliveryChannelProducts'
import { registerDeliveryChannelTools } from './tools/deliveryChannels'
import { registerOnlineOrderingTools } from './tools/onlineOrdering'
import { registerDeliveryActivationTools } from './tools/deliveryActivation'
import { registerDeliveryCourierTools } from './tools/deliveryCourier'
import { registerDeliveryLineActionTools } from './tools/deliveryLineActions'
import { registerProductTools } from './tools/products'
import { registerPackageComponentSalesTools } from './tools/packageComponentSales'
import { registerProductVariantTools } from './tools/productVariants'
import { registerDeviceMenuTools } from './tools/deviceMenus'
import { registerScreenLockTools } from './tools/screenLock'
import { registerFingerprintTools } from './tools/huellasDactilares'
import { registerSetDeviceCashRegisterTools } from './tools/setDeviceCashRegister'
import { registerTrendTools } from './tools/trends'
import { registerMyBusinessesOverviewTool } from './tools/myBusinessesOverview'
import { registerOrganizationTools } from './tools/organizations'
import { registerPaymentLinkTools } from './tools/paymentLinks'
import { registerLoyaltyTools } from './tools/loyalty'
import { registerLoyaltyPromotionTools } from './tools/loyaltyPromotions'
import { registerLateStampTools } from './tools/lateStamp'
import { registerReferralTools } from './tools/referrals'
import { registerSeatTools } from './tools/seats'
import { registerPlanAdminTools } from './tools/planAdmin'
import { registerSaleVerificationTools } from './tools/saleVerifications'
import { registerManualSaleTools } from './tools/manualSale'
import { registerPromoterLocationTools } from './tools/promoterLocation'
import { registerCelularesDeCampoTools } from './tools/celularesDeCampo'
import { registerTerminalLocationTools } from './tools/terminalLocation'
import { registerAccountingTools } from './tools/accounting'
import { registerActivityLogTools } from './tools/activity-log'
import { registerAnnouncementTools } from './tools/announcements'
import { registerLandingLeadTools } from './tools/landingLeads'
import { registerDocumentRequestTools } from './tools/documentRequests'
import { registerCrmTools } from './tools/crm'
import { registerPlatformChargeTools } from './tools/platformCharges'
import { registerPosAppVersionTools } from './tools/posAppVersions'
import { registerSdkPropioTools } from './tools/sdkPropio'
import { registerLaunchCampaignTools } from './tools/launchCampaigns'
import { registerMerchantRoutingTools } from './tools/merchantRouting'
import { registerPassIntegrationTools } from './tools/passIntegrations'
import { registerShopifyTools } from './tools/shopify'
import { registerPrinterTools } from './tools/printers'
import { registerTenderTypeTools } from './tools/tenderTypes'
import { registerAreaTicketTools } from './tools/areaTickets'
import { registerCashOutTools } from './tools/cash-out'
import { registerWhiteLabelOpsTools } from './tools/whiteLabelOps'
import { registerInterVenueTransferTools } from './tools/interVenueTransfers'
import { registerMasterCatalogTools } from './tools/masterCatalog'
import { resolveMasterCatalogAccess } from '@/services/master-catalog/masterCatalogAccess.service'
import { buildMcpInstructions } from './instructions'
import { registerHelpTools } from './tools/help'
import { registerSupportHelpTools } from './tools/supportHelp'
import { SE_OFRECE_PEDIR_ANTICIPO } from '@/services/reservation/seOfrecePedirAnticipo'
import { motivoDeSesionInvalidada } from '@/utils/passwordChangeGuard'
import { MCP_DIRECTORY_RESOURCE_URL, MCP_RESOURCE_URL } from './oauth/config'
import type { McpProfile } from './directory/catalog'

/** Flags gating PlayTelecom / white-label-only tool groups, computed once per connection. */
export interface ToolRegistrationFlags {
  serializedEnabled: boolean
  whiteLabelEnabled: boolean
  catalogEnabled: boolean
}

/**
 * Register every MCP tool group onto `server` for the given scope.
 *
 * Generic tools (venues, sales, orders, inventory, …) are ALWAYS registered — they already
 * gate their own data access per-venue/per-permission at call time. The PlayTelecom / SIM
 * custody / white-label tool groups are only USEFUL to venues with those modules enabled, and
 * listing them for every other tenant is confusing catalog noise (data was never leaked — each
 * tool still gates at call-time — this only controls whether the tool is advertised at all).
 */
export function registerAllTools(server: McpServer, scope: McpScope, flags: ToolRegistrationFlags): void {
  registerHelpTools(server, scope) // product guide for everyone; internal docs only when scope.isSuperAdmin
  registerSupportHelpTools(server, scope)
  registerVenueTools(server, scope)
  registerVenueAdministrationTools(server, scope)
  registerSalesTools(server, scope)
  registerSalesByChannelTools(server, scope)
  registerSalesTodayTools(server, scope)
  registerCompareSalesPeriodsTools(server, scope)
  registerSalesPerLaborHourTools(server, scope)
  registerSettlementReportTools(server, scope)
  registerOrderTools(server, scope)
  registerVoidedItemsTools(server, scope)
  registerTerminalTools(server, scope)
  registerReservationTools(server, scope)
  if (SE_OFRECE_PEDIR_ANTICIPO) registerReservationDepositTools(server, scope)
  registerInventoryTools(server, scope)
  registerPurchaseIvaTools(server, scope) // IVA de compra de un insumo (D8): sólo /mcp libre
  registerRecipeTools(server, scope)
  registerInterVenueTransferTools(server, scope)
  registerProcurementTools(server, scope)
  registerCfdiTools(server, scope)
  registerCommissionTools(server, scope)
  registerStaffPayTools(server, scope)
  registerSubscriptionTools(server, scope)
  registerPlanPricesTools(server, scope) // planes y precios vigentes (sólo lectura): sólo /mcp libre
  registerMenuTools(server, scope)
  registerCatalogInBulkTools(server, scope) // catálogo en bloque (buscar por código, precios, altas, existencias): sólo el MCP libre
  registerStaffTools(server, scope)
  registerFingerprintTools(server, scope) // huellas del POS (ver y quitar): sólo /mcp libre (no está en src/mcp/directory/catalog.ts)
  registerRhTools(server, scope)
  registerReviewTools(server, scope)
  registerCustomerTools(server, scope)
  registerImportCustomersTool(server, scope) // importar clientas con su paquete (hz:c222f6db:D1): sólo /mcp libre
  registerCustomerGroupTools(server, scope)
  registerCampaignTools(server, scope)
  registerReceiptLayoutTools(server, scope)
  registerCustomerDisplayTools(server, scope)
  registerServiceCourseTools(server, scope)
  registerCreditPackTools(server, scope)
  registerGiftCardTools(server, scope) // lectura y operación del gerente; sin candado de plan (el saldo vendido siempre se lee y se opera)
  registerShiftTools(server, scope)
  registerShiftOperationTools(server, scope)
  registerCryptoOperationTools(server, scope)
  registerDiscountTools(server, scope)
  registerKitchenHistoryTools(server, scope) // hz:nube0000:na45839e historial de comandas. Sólo modo libre.
  registerExchangeTools(server, scope) // Exchange reads, review and settings: free mode only, outside the certified catalog.
  registerStoreCreditTools(server, scope) // Saldo a favor: ajuste, saldo del cliente y teléfono. Sólo modo libre; no entra al catálogo certificado.
  registerCorteQueCuadraTools(server, scope) // hz:80ad6cb1:D1 corte que cuadra con el banco. Sólo modo libre.
  registerReviewSettingsTools(server, scope) // La pregunta del dueño y su liga de Google. Sólo modo libre.
  registerUpsellTools(server, scope)
  registerPromotionTools(server, scope)
  registerServiceChargeTools(server, scope)
  registerPaymentTools(server, scope)
  registerPaymentEffectTools(server, scope)
  registerCashMachineTools(server, scope) // máquina de efectivo (1a): cierres y dudas, sólo lectura y sólo /mcp libre
  registerOverviewTools(server, scope)
  registerTableTools(server, scope)
  registerFeatureTools(server, scope)
  registerHybridBillingTools(server, scope)
  registerDeliveryChannelTools(server, scope)
  registerDeliveryChannelProductTools(server, scope)
  registerOnlineOrderingTools(server, scope)
  registerDeliveryActivationTools(server, scope)
  registerDeliveryCourierTools(server, scope)
  registerDeliveryLineActionTools(server, scope)
  registerProductTools(server, scope)
  registerPackageComponentSalesTools(server, scope) // «Dentro de paquete»: sólo /mcp libre (no está en src/mcp/directory/catalog.ts)
  registerProductVariantTools(server, scope) // free mode only: not in the certified directory
  registerDeviceMenuTools(server, scope) // free mode only: not in the certified directory
  registerScreenLockTools(server, scope) // bloqueo de pantalla con PIN: sólo /mcp libre (no está en src/mcp/directory/catalog.ts)
  registerMcpFeedbackTools(server, scope) // reportes de fallas con el «sí» del usuario: sólo /mcp libre (no está en src/mcp/directory/catalog.ts)
  registerSetDeviceCashRegisterTools(server, scope) // caja de un aparato (varias cajas): sólo /mcp libre
  registerTrendTools(server, scope)
  registerMyBusinessesOverviewTool(server, scope) // todas las sucursales juntas: sólo /mcp libre (no está en src/mcp/directory/catalog.ts)
  registerOrganizationTools(server, scope)
  registerPaymentLinkTools(server, scope)
  registerSeatTools(server, scope)
  registerLoyaltyTools(server, scope)
  registerLoyaltyPromotionTools(server, scope) // promociones de lealtad: sólo /mcp libre (no está en src/mcp/directory/catalog.ts)
  registerLateStampTools(server, scope) // sello tardío: sólo /mcp libre (no está en src/mcp/directory/catalog.ts)
  registerReferralTools(server, scope)
  registerPlanAdminTools(server, scope)
  registerAccountingTools(server, scope)
  registerActivityLogTools(server, scope)
  registerAnnouncementTools(server, scope)
  registerLandingLeadTools(server, scope)
  // 🔴 Solo se REGISTRAN para Avoqado: son fichas de plataforma, no de un local. Cada handler
  // vuelve a comprobarlo (defensa doble), y `catalog-no-internals.test.ts` recorre el catálogo
  // de clientes para fijar que aquí no aparecen.
  if (scope.isSuperAdmin) registerLaunchCampaignTools(server, scope)
  if (scope.isSuperAdmin) registerDocumentRequestTools(server, scope)
  // El CRM de ventas de Avoqado (rutina seguimiento-prospectos). Tener llaves crm:* NO amplía isSuperAdmin.
  if (scope.isSuperAdmin) registerCrmTools(server, scope)
  // «Por cobrar» (lo que los clientes le deben a Avoqado): lectura, sólo para Avoqado y sólo en el MCP libre (no está en el directorio).
  if (scope.isSuperAdmin) registerPlatformChargeTools(server, scope)
  if (scope.isSuperAdmin) registerPosAppVersionTools(server, scope)
  // Apagador del SDK propio por terminal: sólo Avoqado y sólo en el MCP libre (no está en el directorio).
  if (scope.isSuperAdmin) registerSdkPropioTools(server, scope)
  registerMerchantRoutingTools(server, scope)
  registerPassIntegrationTools(server, scope)
  registerShopifyTools(server, scope)
  registerPrinterTools(server, scope)
  registerTenderTypeTools(server, scope)
  registerAreaTicketTools(server, scope)

  if (flags.catalogEnabled) registerMasterCatalogTools(server, scope)

  if (flags.serializedEnabled) {
    registerSerializedTools(server, scope)
    registerCelularesDeCampoTools(server, scope)
    registerSaleVerificationTools(server, scope)
    registerManualSaleTools(server, scope)
    registerCashOutTools(server, scope)
  }

  if (flags.whiteLabelEnabled) {
    registerPromoterLocationTools(server, scope)
    // terminal_location is white-label-only (gates on isWhiteLabelOrg at call time) — register it
    // here so non-white-label connections don't see it in their tool catalog either.
    registerTerminalLocationTools(server, scope)
    // White-label dashboard ops (attendance, presence, promoter deposits/detail, org analytics).
    registerWhiteLabelOpsTools(server, scope)
  }
}

/**
 * What every MCP server of this process announces in `initialize`. The SDK declares `tools` when the first tool is
 * registered; declaring it up front makes the handshake server — which registers none — announce the same thing. A
 * server that announced no tools would never be asked for its list. Pinned against a full build in the tests.
 */
const SERVER_INFO = { name: 'avoqado-customer-mcp', version: '0.1.0' }
const SERVER_CAPABILITIES = { tools: { listChanged: true } }

/** A bare MCP server with the process-wide identity, capabilities and instructions. */
export function createMcpServer(isSuperAdmin: boolean, profile: McpProfile = 'manual'): McpServer {
  return new McpServer(profile === 'directory' ? { ...SERVER_INFO, name: 'avoqado-directory-mcp' } : SERVER_INFO, {
    instructions: buildMcpInstructions({ isSuperAdmin, directory: profile === 'directory' }),
    capabilities: SERVER_CAPABILITIES,
  })
}

/**
 * The server for the handshake (`initialize`, `ping`): it needs to know only whether the caller is a superadmin (the
 * one thing that changes its answer) — one indexed query instead of the whole scope. That is what lets the MCP guard
 * give the handshake no slot, so a new conversation can always connect (Codex, round 3).
 */
export async function buildHandshakeServer(staffId: string, profile: McpProfile = 'manual'): Promise<McpServer> {
  return createMcpServer(await isActiveSuperAdmin(staffId), profile)
}

/**
 * Build a per-request MCP server bound to the caller's resolved scope.
 * `paraLista` (D19): a lone `tools/list`. Its answer comes from the copy of this exact connection when there is one; when
 * not, `llaveDeLista` tells the caller under which key to keep the answer this full server is about to send.
 */
async function buildServerForIdentity(
  staffId: string,
  activeOrg: string,
  scopes?: string[],
  profile: McpProfile = 'manual',
  clientId: string | null = null,
  paraLista = false,
): Promise<{ server: McpServer; llaveDeLista?: string }> {
  const scope = await resolveScope(staffId, activeOrg)
  // Never discard an explicit empty grant or give legacy tokens implicit write access.
  scope.scopes = scopes ?? ['mcp:read']
  // Qué app hizo cada escritura (evidencia si un cliente dice «yo no fui»): auditMcpWrite la toma del alcance.
  if (clientId) scope.clientId = clientId

  const isSuperAdmin = scope.isSuperAdmin === true
  const server = createMcpServer(isSuperAdmin, profile)
  // Log every tool call (must run BEFORE registering tools). isSuperAdmin: raw errors for staff,
  // sanitized (generic message + ref) for customers — see sanitizeThrownError.
  instrumentTools(server, { staffId, org: activeOrg, isSuperAdmin: isSuperAdmin && profile === 'manual', clientId })
  configureToolCatalog(server, scope, profile)

  const [serializedEnabled, whiteLabelEnabled, catalogAccess] = await Promise.all([
    moduleService.anyVenueHasModule(scope.allowedVenueIds, MODULE_CODES.SERIALIZED_INVENTORY),
    moduleService.anyVenueHasModule(scope.allowedVenueIds, MODULE_CODES.WHITE_LABEL_DASHBOARD),
    scope.organizationId && scope.orgRole && !scope.isSuperAdmin
      ? resolveMasterCatalogAccess({
          organizationId: scope.organizationId,
          principal: { type: 'HUMAN', staffId: scope.staffId, impersonating: false },
          capability: 'READ_CONTENT',
          requiredGate: 'CORE',
        })
      : Promise.resolve(null),
  ])
  // The 2026-09-23 brake: a `catch` on this path (per-venue access, catalog access) may have swallowed the
  // cutoff of one of its reads and answered "no access". A server built from that would list fewer tools than
  // the caller is entitled to, and tools/list would hand it over as good. Never deliver a partial build.
  const cut = pendingCancellation()
  if (cut) throw cut
  const flags = { serializedEnabled, whiteLabelEnabled, catalogEnabled: catalogAccess?.canRead === true }
  // D19: registering ~460 tools and converting their schemas held the event loop 209–457 ms per tools/list in production.
  // The key holds EVERYTHING the registration receives (the whole scope, resolved again on this very request, the flags,
  // the profile and the instrumentation identity), so two connections that could see different tools never share a list.
  const llaveDeLista = paraLista
    ? (llaveDeListaMcp({ perfil: profile, banderas: flags, alcance: { scope, conexion: { staffId, activeOrg, clientId } } }) ?? undefined)
    : undefined
  const guardada = llaveDeLista ? listaMcpGuardada(llaveDeLista) : undefined
  if (guardada) {
    // Same identity, capabilities and instructions as the full server (createMcpServer), and the list it sent.
    const ligero = createMcpServer(isSuperAdmin, profile)
    ligero.server.setRequestHandler(ListToolsRequestSchema, () => guardada as ListToolsResult)
    return { server: ligero }
  }
  registerAllTools(server, scope, flags)
  return { server, llaveDeLista }
}

/**
 * Express handler for POST /mcp (stateless per request).
 * Phase 1: requireBearerAuth populated req.auth.extra ({ staffId, activeOrg }) via
 * provider.verifyAccessToken. Phase-0 dev server passes a raw bearer header instead.
 */
async function handleMcpProfileRequest(req: Request, res: Response, profile: McpProfile): Promise<void> {
  // Running work of this request: the MCP guard frees the caller's slot only when it (and every tool it
  // started) is over — a closed connection does not stop it.
  const endWork = beginWork()
  const startedAt = Date.now()
  try {
    let staffId: string
    let activeOrg: string
    let scopes: string[] | undefined
    let clientId: string | null = null
    const extra = (req as { auth?: { extra?: Record<string, unknown> } }).auth?.extra
    if (extra && typeof extra.staffId === 'string' && typeof extra.activeOrg === 'string') {
      const resource = (req as Request & { auth?: { resource?: URL } }).auth?.resource
      if (resource?.href !== (profile === 'directory' ? MCP_DIRECTORY_RESOURCE_URL : MCP_RESOURCE_URL).href)
        throw new Error('Invalid MCP token resource')
      staffId = extra.staffId
      activeOrg = extra.activeOrg
      // provider.verifyAccessToken threads the token's real granted scopes here.
      if (Array.isArray(extra.scopes)) scopes = extra.scopes.filter((s): s is string => typeof s === 'string')
      if (typeof extra.clientId === 'string') clientId = extra.clientId
    } else {
      const token = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '')
      const payload = verifyMcpToken(token, profile) // throws on bad / expired / wrong-audience → 401 below
      // Codex S4: el mismo corte de sesión que en `provider.verifyAccessToken` (este es el camino del
      // servidor de desarrollo, sin `requireBearerAuth`). El mensaje dice «token» → 401 abajo.
      if (await motivoDeSesionInvalidada(payload.sub, emisionDeCadena(payload))) throw new Error('MCP token revoked by session cutoff')
      staffId = payload.sub
      activeOrg = payload.org
      scopes = payload.scp
      clientId = payload.cid ?? null
    }
    const message = describeMcpMessage(req.body)
    const isHandshake = message.kind === 'request' && MCP_HANDSHAKE_METHODS.has(message.method ?? '')
    // D19: only a lone tools/list uses or fills the copy; a batch, tools/call or anything else builds as always.
    const esLista = message.kind === 'request' && message.method === 'tools/list'
    const { server, llaveDeLista } = isHandshake
      ? { server: await buildHandshakeServer(staffId, profile), llaveDeLista: undefined }
      : await buildServerForIdentity(staffId, activeOrg, scopes, profile, clientId, esLista)
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
    if (llaveDeLista) {
      // The answer this full server sends is the one to keep: guardarListaMcp ignores anything without a tools array.
      const enviar = transport.send.bind(transport)
      transport.send = (mensaje, opciones) => {
        if ('result' in mensaje) guardarListaMcp(llaveDeLista, mensaje.result)
        return enviar(mensaje, opciones)
      }
    }
    res.on('close', () => {
      void transport.close()
    })
    await server.connect(transport)
    await transport.handleRequest(req, res, req.body)
  } catch (err) {
    // The 2026-09-23 brake cut the request (deadline passed or client gone) while the scope was being
    // resolved. That is the brake working, not a server failure: warn, and tell the assistant why.
    if (isRequestCancelledError(err)) {
      logger.warn('[MCP] petición cancelada', { mcp: true, reason: err.reason })
      // No tool ran, so its wrapper never wrote the audit row: record each cut tool call here.
      const summary = describeMcpMessage(req.body)
      const extra = (req as { auth?: { extra?: Record<string, unknown> } }).auth?.extra
      for (const message of summary.kind === 'batch' ? (summary.items ?? []) : [summary]) {
        if (message.kind !== 'request' || message.method !== 'tools/call' || !message.tool) continue
        recordCancelledToolCall({
          toolName: message.tool,
          staffId: typeof extra?.staffId === 'string' ? extra.staffId : null,
          orgId: typeof extra?.activeOrg === 'string' ? extra.activeOrg : null,
          clientId: typeof extra?.clientId === 'string' ? extra.clientId : null,
          venueId: message.venueId ?? null,
          reason: err.reason,
          durationMs: Date.now() - startedAt,
        })
      }
      respondMcpCancelled(req, res, err)
      return
    }
    // The old bare `catch {}` swallowed EVERY error as a silent 401 — which made connect
    // failures invisible (a bad token and a server-side error looked identical). Log it, and
    // return 401 only for genuine auth failures; everything else (scope resolution, DB,
    // transport) is a 500 so the client doesn't get stuck re-authenticating against a server bug.
    const message = (err as Error)?.message ?? String(err)
    const isAuth = /token|unauthorized|audience|expired|jwt|invalid_grant/i.test(message)
    logger.error('[MCP] connect failed', { mcp: true, status: isAuth ? 401 : 500, message })
    if (!res.headersSent) res.status(isAuth ? 401 : 500).json({ error: isAuth ? 'unauthorized' : 'server_error' })
  } finally {
    endWork()
  }
}

export async function handleMcpRequest(req: Request, res: Response): Promise<void> {
  return handleMcpProfileRequest(req, res, 'manual')
}

export async function handleDirectoryMcpRequest(req: Request, res: Response): Promise<void> {
  return handleMcpProfileRequest(req, res, 'directory')
}
