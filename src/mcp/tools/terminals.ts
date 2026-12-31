import { randomUUID } from 'crypto'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { DeviceFormFactor, Prisma, TerminalPaymentRequestStatus, TerminalStatus, TerminalType } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import type { McpScope } from '../scope'
import { createGuard } from '../guard'
import { text } from '../respond'
import { auditMcpWrite } from '../audit'
import { requireWriteScopeAlways } from '../requireWriteScopeAlways'
import { exigirImporteQueRespete, resolveTerminalRefundTarget } from '@/services/tpv/terminalRefundTarget'
import { exigirQueNoRijaSoloSaldoEnTerminal } from '@/services/storeCredit/soloSaldoEnTerminal'
import AppError from '@/errors/AppError'
import { GiftCardError, ventaDeTarjetasSeDevuelveCompleta } from '@/services/giftCards/giftCardErrors'
import { readOperatorResolution } from '@/services/tpv/no-instrument-resolution.service'
import {
  SOLO_BLOQUEA_EN_ESTRICTO,
  UNRESOLVED_FINANCIAL_OUTCOME,
  desenlaceCanonico,
  fueSoltadaPorPolitica,
  proyectarEstado,
  terminalPaymentService,
} from '@/services/terminal-payment.service'
import { invalidarVenuesEstrictos } from '@/services/terminal-payment-strictness'
import {
  assertDeviceActionSupported,
  DEVICE_CAPABILITY_SELECT,
  resolveConfigurableSettings,
  toDeviceManagementDto,
} from '@/services/device-capabilities.service'
import { parseStoredDeviceDiagnostics } from '@/services/mobile/deviceDiagnostics'
import { creditoAlDevolverEnCaja } from '@/services/online-ordering/salida/enEspera'
import { BAJA_CON_LA_DEVOLUCION, CUENTA_CON_DUENA, laCuenta, QUE_PASA_CON_EL_CREDITO, tarjetasQueSeApagan } from './payments'
import { formatoPesos } from '@/services/giftCards/giftCardLimits'
import { formasGuardadasDeLaSerie, normalizeTerminalSerialNumber } from '@/utils/terminalSerial'
import { cayoEnOtro, siSeRepite } from '../loQueSeVio'

/**
 * Un dispositivo cuenta como "en línea" si reportó en los últimos 5 minutos. Mismo
 * criterio que usa el dashboard (`avoqado-web-dashboard/src/lib/terminal-status.ts`),
 * para que el MCP y la pantalla nunca se contradigan.
 */
const ONLINE_WINDOW_MS = 5 * 60 * 1000

/**
 * Lo que la VENTANA DE CONFIRMACIÓN dejó escrito al liberar un negativo sin evidencia (`releaseUnprovenNegative` escribe
 * `resultJson.releasedAfterWindow = { windowMs, releasedAt, origen }`). Cualquier otra forma ⇒ `null`: el operador nunca
 * lee un instante inventado a partir de un sobre a medias.
 */
export function proyectarLiberacionPorVentana(resultJson: unknown): { windowMs: number; releasedAt: string; origen: string } | null {
  const sobre = resultJson && typeof resultJson === 'object' && !Array.isArray(resultJson) ? (resultJson as Record<string, unknown>) : null
  const l = sobre?.releasedAfterWindow
  if (!l || typeof l !== 'object' || Array.isArray(l)) return null
  const { windowMs, releasedAt, origen } = l as Record<string, unknown>
  if (typeof windowMs !== 'number' || typeof releasedAt !== 'string' || typeof origen !== 'string') return null
  return { windowMs, releasedAt, origen }
}

/**
 * La declaración del cajero «no se presentó tarjeta» guardada en el vínculo del intento, reducida a lo que un operador
 * necesita: quién (`staffId`), cómo se autorizó (`by`: la sesión de la terminal o el PIN de un supervisor) y cuándo.
 * 🔴 Nunca el `bodyHash`, el `staffVenueId` ni el estado previo: son internos de la idempotencia, no información del cobro.
 */
export function proyectarDeclaracionDelCajero(
  operatorResolution: unknown,
): { by: 'SESSION' | 'SUPERVISOR_PIN' | 'AUTOMATIC'; staffId: string; acceptedAt: string } | null {
  const r = readOperatorResolution(operatorResolution)
  return r ? { by: r.by, staffId: r.staffId, acceptedAt: r.acceptedAt } : null
}

export interface TerminalInput {
  name: string
  serialNumber: string | null
  status: string
  config: unknown
  configOverrides: unknown
  customerDisplayInverted: boolean
}

export interface TerminalConfigReport {
  name: string
  serialNumber: string | null
  status: string
  settings: { showCheckout?: boolean; showQuickPayment?: boolean; enableShifts?: boolean }
  flags: string[]
  // Mostrador invertido: el cliente ve la pantalla grande y el cajero la chica. Por DISPOSITIVO.
  customerDisplayInverted: boolean
}

/** Pure: merge config.settings + configOverrides, surface key TPV flags, detect known gaps. */
export function auditTerminalConfig(t: TerminalInput): TerminalConfigReport {
  const cfg = t.config && typeof t.config === 'object' ? (t.config as Record<string, unknown>) : {}
  const base = (cfg.settings && typeof cfg.settings === 'object' ? (cfg.settings as Record<string, unknown>) : {}) ?? {}
  const overrides = t.configOverrides && typeof t.configOverrides === 'object' ? (t.configOverrides as Record<string, unknown>) : {}
  const merged = { ...base, ...overrides }

  const settings = {
    showCheckout: merged.showCheckout as boolean | undefined,
    showQuickPayment: merged.showQuickPayment as boolean | undefined,
    enableShifts: merged.enableShifts as boolean | undefined,
  }

  const flags: string[] = []
  if (settings.showCheckout === true && settings.showQuickPayment === false) {
    flags.push('checkout_on_quickpay_off')
  }

  return {
    name: t.name,
    serialNumber: t.serialNumber,
    status: t.status,
    settings,
    flags,
    customerDisplayInverted: t.customerDisplayInverted,
  }
}

/** Lo que se contesta de un cobro que ya no está en duda: casi siempre el sistema lo resolvió solo mientras la persona leía. */
const YA_SE_SABE: Record<ReturnType<typeof desenlaceCanonico>['outcome'], string> = {
  CHARGED: 'Ese cobro ya no está en duda: sí se cobró. No vuelvas a pasar la tarjeta.',
  NOT_CHARGED: 'Ese cobro ya no está en duda: no se cobró. La venta se puede volver a cobrar.',
  UNRESOLVED:
    'Ese cobro todavía no tiene resultado: puede seguir en la terminal. No vuelvas a pasar la tarjeta; consúltalo otra vez en un minuto.',
}

const PREGUNTA_SI_SE_REVISO =
  'Muéstrale este mensaje a la persona y pregúntale si de verdad alguien revisó la pantalla de la terminal; sin eso, no confirmes.'

/** La excepción de «Sólo saldo a favor», como la lee la persona. */
const POR_QUE_SALE_A_LA_TARJETA = {
  DEFECTIVE: 'el producto salió defectuoso',
  ACCIDENTAL_CHARGE: 'fue un cobro por error',
  FRAUDULENT_CHARGE: 'fue un cobro fraudulento',
  CANCELLED_ORDER: 'la cuenta se canceló',
} as const

export function registerTerminalTools(server: McpServer, scope: McpScope) {
  const guard = createGuard(scope)
  const terminalReadScope = (venueId?: string) => {
    guard.venueFilter(venueId)
    const requested = venueId ? [venueId] : scope.allowedVenueIds
    if (venueId) guard.requirePermission('tpv:read', venueId)
    const included = requested.filter(id => guard.tienePermiso('tpv:read', id))
    if (!included.length && requested.length) guard.requirePermission('tpv:read', requested[0])
    return {
      where: { venueId: { in: included } },
      coverage: {
        requested: requested.length,
        included: included.length,
        excluded: requested.length - included.length,
        complete: requested.length === included.length,
        note: included.length < requested.length ? 'Resultado parcial: algunas sucursales no permiten consultar terminales.' : null,
      },
    }
  }

  server.tool(
    'audit_terminals',
    "Audit the TPV config of your venues' terminals: each terminal's effective showCheckout/showQuickPayment/enableShifts and flags known config gaps (e.g. checkout on while quick-pay off). Pass venueId to focus one venue.",
    {
      venueId: z.string().optional().describe('Focus one venue (must be in your scope); omit for all your venues'),
      limit: z.number().int().min(1).max(200).optional().describe('Page size (default 100); counters describe this page'),
      offset: z.number().int().min(0).optional().describe('Offset from the previous page'),
    },
    async ({ venueId, limit = 100, offset = 0 }) => {
      const { where, coverage } = terminalReadScope(venueId)
      const filter = where
      const total = await prisma.terminal.count({ where: filter })
      const terminals = await prisma.terminal.findMany({
        where: filter,
        select: {
          name: true,
          serialNumber: true,
          status: true,
          config: true,
          configOverrides: true,
          customerDisplayInverted: true,
          venue: { select: { name: true } },
        },
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
        take: limit,
        skip: offset,
      })
      const reports = terminals.map(t => ({ venue: t.venue?.name, ...auditTerminalConfig(t as unknown as TerminalInput) }))
      return text({
        coverage,
        total,
        countsScope: 'page',
        hasMore: offset + reports.length < total,
        nextOffset: offset + reports.length < total ? offset + reports.length : null,
        count: reports.length,
        flaggedCount: reports.filter(r => r.flags.length > 0).length,
        terminals: reports,
      })
    },
  )

  server.tool(
    'list_devices',
    'List the devices connected to your venues: PAX/NexGo payment terminals plus any phone, tablet or POS that installed Avoqado and signed in (Sunmi, iPhone, iPad, Android). Shows what kind of device it is, whether it is online right now, who used it last, and when it was first seen. Use it to answer "how many devices are running in my venue", "which device is offline", or to find the device behind a problem. Filter by formFactor (PHONE, TABLET, HANDHELD_POS, COUNTERTOP_POS, DESKTOP, UNKNOWN) or by onlyOnline. Retired devices are hidden unless includeRetired is true. Each device also reports `capabilities.configurableSettings`: which TPV settings THAT KIND of device can change from its own Settings screen (a POS tablet only obeys the checkout screens; a payment terminal has the full catalog; a printer or KDS none). Use `terminal_checkout_screens` to see what each device currently has turned on. Each device also reports `vales` for businesses that use area tickets: whether it issues tickets (and for which area), charges them at the register or delivers them, and `papelElegido` = false when a device that signed in by itself has never had that role chosen.',
    {
      venueId: z.string().optional().describe('Focus one venue (must be in your scope); omit for all your venues'),
      formFactor: z
        .enum(['PHONE', 'TABLET', 'HANDHELD_POS', 'COUNTERTOP_POS', 'DESKTOP', 'UNKNOWN'])
        .optional()
        .describe('Only devices of this kind'),
      onlyOnline: z.boolean().optional().describe('Only devices that reported in the last 5 minutes'),
      selfRegisteredOnly: z
        .boolean()
        .optional()
        .describe('Only devices that registered themselves by signing in (excludes terminals an admin provisioned)'),
      includeRetired: z.boolean().optional().describe('Include devices that were retired (default false)'),
      limit: z.number().int().min(1).max(200).optional().describe('Page size (default 100); counters describe this page'),
      offset: z.number().int().min(0).optional().describe('Offset from the previous page'),
    },
    async ({ venueId, formFactor, onlyOnline, selfRegisteredOnly, includeRetired, limit = 100, offset = 0 }) => {
      const { where, coverage } = terminalReadScope(venueId)
      const onlineSince = new Date(Date.now() - ONLINE_WINDOW_MS)

      const filter = {
        ...where,
        ...(formFactor ? { formFactor: formFactor as DeviceFormFactor } : {}),
        ...(selfRegisteredOnly ? { selfRegistered: true } : {}),
        ...(includeRetired ? {} : { status: { not: TerminalStatus.RETIRED } }),
        ...(onlyOnline ? { lastHeartbeat: { gte: onlineSince } } : {}),
      }
      const total = await prisma.terminal.count({ where: filter })
      const rows = await prisma.terminal.findMany({
        where: filter,
        select: {
          id: true,
          name: true,
          ...DEVICE_CAPABILITY_SELECT,
          status: true,
          brand: true,
          model: true,
          modelIdentifier: true,
          formFactor: true,
          osVersion: true,
          version: true,
          serialNumber: true,
          deviceUid: true,
          selfRegistered: true,
          firstSeenAt: true,
          lastHeartbeat: true,
          lastStaffId: true,
          canIssueAreaTickets: true,
          canCheckoutAreaTickets: true,
          canDeliverAreaTickets: true,
          areaRoleChosenAt: true,
          fulfillmentArea: { select: { name: true } },
          venue: { select: { name: true } },
        },
        orderBy: [{ lastHeartbeat: 'desc' }, { name: 'asc' }, { id: 'asc' }],
        take: limit,
        skip: offset,
      })

      // El nombre del último usuario se resuelve en un solo query, no uno por renglón.
      const staffIds = [...new Set(rows.map(r => r.lastStaffId).filter((id): id is string => Boolean(id)))]
      const staff = staffIds.length
        ? await prisma.staff.findMany({
            where: { id: { in: staffIds } },
            select: { id: true, firstName: true, lastName: true },
            take: staffIds.length,
          })
        : []
      const staffById = new Map(staff.map(s => [s.id, [s.firstName, s.lastName].filter(Boolean).join(' ').trim()]))

      const projectionNow = new Date()
      const devices = rows.map(row => {
        const r = toDeviceManagementDto(row, { now: projectionNow })

        return {
          id: r.id,
          venue: r.venue?.name,
          name: r.name,
          kind: r.formFactor ?? DeviceFormFactor.UNKNOWN,
          type: r.type,
          brand: r.brand,
          model: r.model,
          modelIdentifier: r.modelIdentifier,
          osVersion: r.osVersion,
          appVersion: r.version,
          // `serialNumber` sólo existe donde el hardware lo expone (Sunmi, PAX). Un iPhone
          // nunca lo da — por eso Square marca su equivalente como "where available".
          serialNumber: r.serialNumber,
          // true = apareció solo al hacer login; false = lo dio de alta un admin.
          selfRegistered: r.selfRegistered,
          online: Boolean(r.lastHeartbeat && r.lastHeartbeat >= onlineSince),
          status: r.status,
          lastSeenAt: r.lastHeartbeat?.toISOString() ?? null,
          firstSeenAt: r.firstSeenAt?.toISOString() ?? null,
          lastUsedBy: r.lastStaffId ? (staffById.get(r.lastStaffId) ?? null) : null,
          customerDisplayInverted: r.customerDisplayInverted,
          customerDisplayRequest: r.customerDisplayRequest,
          customerDisplayRequestVersion: r.customerDisplayRequestVersion,
          capabilities: r.capabilities,
          // Misma identidad que usa el POS para su outbox offline y el hub LAN.
          deviceUid: r.deviceUid,
          // D3: qué hace en los vales por área, como lo muestra el panel.
          vales: {
            emite: row.canIssueAreaTickets,
            cobra: row.canCheckoutAreaTickets,
            entrega: row.canDeliverAreaTickets,
            area: row.fulfillmentArea?.name ?? null,
            papelElegido: !(row.selfRegistered && row.areaRoleChosenAt == null),
          },
        }
      })

      const byKind: Record<string, number> = {}
      for (const d of devices) byKind[d.kind] = (byKind[d.kind] ?? 0) + 1

      return text({
        coverage,
        total,
        countsScope: 'page',
        hasMore: offset + devices.length < total,
        nextOffset: offset + devices.length < total ? offset + devices.length : null,
        count: devices.length,
        onlineCount: devices.filter(d => d.online).length,
        selfRegisteredCount: devices.filter(d => d.selfRegistered).length,
        byKind,
        devices,
      })
    },
  )

  server.tool(
    'get_device_performance',
    'See how the computer of a Windows POS draws its screen, from the last report it sent (it reports by itself while the POS is open). Returns `performance` (FLUID = smooth; LIGHT = it works with a lighter way of drawing; INSUFFICIENT = the computer takes too long to draw and the POS responds slowly), `api` (how it ended up drawing: DIRECT3D or OPENGL use the video card; SOFTWARE_FAST or SOFTWARE_COMPAT draw without it), `paintMs` (milliseconds the first screen took to draw), `drawingMode` (what is chosen on that computer: AUTO = automatic; FAST = fast mode), `forced` (fast mode is in effect right now), `failed` (fast mode did not work on that computer and it went back to automatic on its own), `manual` (the mode was set by hand on the computer) and `receivedAt` (when Avoqado received the report). When `drawingMode` and `forced` disagree and neither `manual` nor `failed` is true, the change applies the next time the POS is opened. Use it to answer "why is the POS slow on this computer?". Identify the device by its id (from list_devices). A device that never sent a readable report (phones, tablets, payment terminals, or a Windows POS on an older version) comes back with measured:false ("sin medir"), not an error. Read-only: the mode is changed on the computer itself (the "Activar modo rápido" notice or Más › Modo de dibujo).',
    {
      venueId: z.string().optional().describe('Focus one venue (must be in your scope); omit to look in all your venues'),
      terminalId: z.string().min(1).describe('The device id (from list_devices)'),
    },
    async ({ venueId, terminalId }) => {
      const { where, coverage } = terminalReadScope(venueId)
      const row = await prisma.terminal.findFirst({
        where: { ...where, id: terminalId },
        select: { id: true, name: true, deviceDiagnostics: true, venue: { select: { name: true } } },
      })
      if (!row) return text({ coverage, found: false, error: 'No encontré ese aparato en tus sucursales.' })

      const device = { id: row.id, venue: row.venue?.name, name: row.name }
      // Lo guardado se valida campo por campo: vacío o ilegible es «sin medir», nunca un error.
      const r = parseStoredDeviceDiagnostics(row.deviceDiagnostics)
      if (!r) {
        return text({
          coverage,
          device,
          measured: false,
          message:
            'Sin medir: este aparato no ha mandado cómo dibuja su pantalla. Sólo lo manda el POS de Windows en su versión nueva, mientras está abierto.',
        })
      }
      return text({
        coverage,
        device,
        measured: true,
        performance: r.performance,
        api: r.api,
        paintMs: r.paintMs,
        drawingMode: r.drawingMode,
        forced: r.forced,
        failed: r.failed,
        manual: r.manual,
        receivedAt: r.receivedAt,
      })
    },
  )

  server.tool(
    'terminal_checkout_screens',
    'See what each device currently shows the customer during a charge: whether it asks for a star rating and whether it offers a tip. Use it to answer "why does this tablet still ask for stars?" or "is the tip screen off on the counter iPad?". `configurable` says whether that setting can be changed from the device\'s own Settings screen (POS phones/tablets) or only from the Avoqado dashboard (payment terminals). Read-only: to change it, the owner turns it off on the device (Más > Configuración) or in the dashboard.',
    {
      venueId: z.string().optional().describe('Focus one venue (must be in your scope); omit for all your venues'),
      terminalId: z.string().optional().describe('Look up one specific device by its id'),
      limit: z.number().int().min(1).max(200).optional().describe('Page size (default 100); counters describe this page'),
      offset: z.number().int().min(0).optional().describe('Offset from the previous page'),
    },
    async ({ venueId, terminalId, limit = 100, offset = 0 }) => {
      const { where, coverage } = terminalReadScope(venueId)

      const filter = {
        ...where,
        ...(terminalId ? { id: terminalId } : {}),
        status: { not: TerminalStatus.RETIRED },
      }
      const total = await prisma.terminal.count({ where: filter })
      const rows = await prisma.terminal.findMany({
        where: filter,
        // `config` es un JSON por terminal; el tope de 100 lo mantiene acotado igual que
        // `list_devices` (regla `bounded-queries-and-server-load.md`).
        select: { id: true, name: true, type: true, config: true, venue: { select: { name: true } } },
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
        take: limit,
        skip: offset,
      })

      const devices = rows.map(row => {
        const guardados = ((row.config as any)?.settings ?? {}) as Record<string, unknown>
        const configurables = resolveConfigurableSettings(row.type)
        const leer = (llave: 'showReviewScreen' | 'showTipScreen') => ({
          // Ausente = el default del server (encendido), que es lo que el aparato obedece.
          enabled: typeof guardados[llave] === 'boolean' ? (guardados[llave] as boolean) : true,
          configurable: configurables.includes(llave),
        })

        return {
          id: row.id,
          venue: row.venue?.name,
          name: row.name,
          type: row.type,
          asksForRating: leer('showReviewScreen'),
          asksForTip: leer('showTipScreen'),
        }
      })

      return text({
        coverage,
        total,
        countsScope: 'page',
        hasMore: offset + devices.length < total,
        nextOffset: offset + devices.length < total ? offset + devices.length : null,
        count: devices.length,
        devices,
      })
    },
  )

  server.tool(
    'terminal_payment_requests',
    'See POS→terminal charge requests for your venues: which terminals are currently BUSY (an active charge in flight) and recent charges from the last 24h with their outcome (completed/failed/cancelled/timed_out/unknown). Use it to tell whether a terminal is stuck (an UNKNOWN result protects the sale until its outcome is confirmed; a reconnect or elapsed time does not prove no charge) or to check what happened to one charge. Read `outcome` to answer "was the card charged?": CHARGED (a Payment exists), NOT_CHARGED (supported by terminal/server evidence or an explicit cashier declaration that no card was presented — see `outcomeEvidence` and `evidenceClass`; OPERATOR is human testimony, not a bank decline) or UNRESOLVED (nobody proved anything: the charge still reserves the terminal, which is what `busy` means). `status` is the same value the POS sees, so a failed/cancelled charge with no evidence is reported as UNKNOWN on purpose. Each row also carries the customer the POS attached to that charge (customerId, null when the sale was anonymous). A charge the server refused before it ever reached the terminal (terminal offline, busy or from another location; sale cancelled, already paid or missing) is listed as failed with rejectedAtAdmission:true and its reason in failureCode: nothing reached the terminal, so no card was charged. Amounts are in pesos. `releasedAfterWindow` (window, instant, origin) means the 30-s confirmation window released this charge for lack of evidence; a later bank approval reopens it and is flagged. The window only does that where the bank notification (webhook) of every account that terminal could charge with is proven; otherwise it frees only the terminal for other sales and the charge stays UNRESOLVED (timed_out) until a person confirms on the terminal whether it was charged, or a bank approval reconciles it. Each attempt carries `operatorResolution` (who declared no card was presented, how it was authorized — the terminal session or a supervisor PIN — and when) or null. Charges started ON the terminal (quick payments, no POS request) are listed apart in `localResolutions` (last 24h): who declared it and when — `kind` NO_INSTRUMENT_PRESENTED (no card presented), UNCHARGED_VERIFIED (a cashier checked the terminal and says it was not charged; the amount the terminal reported is in the activity log) or NO_BANK_TRACE_AFTER_WINDOW (the terminal released it itself). Testimony, never a bank decline. The processor webhook can confirm a charge before the terminal reports it: each row also says who confirmed it first (`closedVia`: terminal or webhook, keeping the same winning payment), lists the attempts the terminal opened for it (`attempts`, at most 25 per charge; `attemptsTruncated`/`attemptsTotal` say when there are more) and which one won (`winnerAttemptId`). To page through ALL the attempts of one charge, call again with `attemptsRequestId` (that requestId) and, from the second page on, `attemptsAfter` = the `attemptsNextCursor` returned by the previous page.',
    {
      venueId: z.string().optional().describe('Focus one venue (must be in your scope); omit for all your venues'),
      limit: z.number().int().positive().max(100).optional().describe('Charge requests per page (default 100)'),
      offset: z.number().int().min(0).optional().describe('Use nextOffset to continue through requests'),
      localResolutionsOffset: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe('Use localResolutionsNextOffset to continue through local declarations'),
      requestId: z.string().optional().describe('Look up one specific charge request by its requestId'),
      attemptsRequestId: z
        .string()
        .optional()
        .describe('Page through ALL the attempts of ONE charge (its requestId): returns only `attempts` for it, 25 per page'),
      attemptsAfter: z
        .string()
        .max(64)
        .optional()
        .describe('With attemptsRequestId: the `attemptsNextCursor` of the previous page (an attemptId); omit for the first page'),
    },
    async ({ venueId, requestId, attemptsRequestId, attemptsAfter, limit = 100, offset = 0, localResolutionsOffset = 0 }) => {
      const { where, coverage } = terminalReadScope(venueId)
      // Codex R4 (P2): CONTINUACIÓN por solicitud — la ventana de 25 por solicitud dice que está recortada; esto es cómo se
      // llega al resto. Keyset sobre (createdAt, attemptId), sin tope global que otra solicitud pueda agotar.
      if (attemptsRequestId) {
        const fila = await prisma.terminalPaymentRequest.findFirst({
          where: { ...where, requestId: attemptsRequestId },
          select: { requestId: true },
        })
        if (!fila) return text({ coverage, ok: false, error: 'No existe ese cobro en tu alcance' })
        const TOPE = 25
        let despues: Prisma.TerminalPaymentAttemptLinkWhereInput = {}
        if (attemptsAfter) {
          const ancla = await prisma.terminalPaymentAttemptLink.findUnique({
            where: { attemptId: attemptsAfter },
            select: { requestId: true, attemptId: true, createdAt: true },
          })
          if (!ancla || ancla.requestId !== fila.requestId) {
            return text({
              coverage,
              ok: false,
              error: 'El cursor de intentos no pertenece a ese cobro. Vuelve a consultar desde el inicio.',
            })
          }
          despues = { OR: [{ createdAt: { gt: ancla.createdAt } }, { createdAt: ancla.createdAt, attemptId: { gt: ancla.attemptId } }] }
        }
        const [lote, attemptsTotal] = await Promise.all([
          prisma.terminalPaymentAttemptLink.findMany({
            where: { requestId: fila.requestId, ...despues },
            orderBy: [{ createdAt: 'asc' }, { attemptId: 'asc' }],
            take: TOPE + 1,
            select: { attemptId: true, createdAt: true, operatorResolution: true },
          }),
          prisma.terminalPaymentAttemptLink.count({ where: { requestId: fila.requestId } }),
        ])
        const hasMore = lote.length > TOPE
        const attempts = lote.slice(0, TOPE).map(v => ({
          attemptId: v.attemptId,
          linkedAt: new Date(v.createdAt).toISOString(),
          operatorResolution: proyectarDeclaracionDelCajero(v.operatorResolution),
        }))
        return text({
          coverage,
          requestId: fila.requestId,
          attempts,
          attemptsTotal,
          attemptsNextCursor: hasMore ? attempts[attempts.length - 1].attemptId : null,
        })
      }
      const since = new Date(Date.now() - 24 * 60 * 60 * 1000) // rolling 24h (duration, not a calendar date)
      const requestFilter = {
        ...where,
        // Include old unresolved charges too: elapsed time never proves the card was not charged.
        ...(requestId ? { requestId } : { OR: [UNRESOLVED_FINANCIAL_OUTCOME, { createdAt: { gte: since } }] }),
      }
      const total = await prisma.terminalPaymentRequest.count({ where: requestFilter })
      const rows = await prisma.terminalPaymentRequest.findMany({
        where: requestFilter,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: limit,
        skip: offset,
      })
      // S8 (webhook como primer confirmador): los intentos que la terminal abrió por solicitud y cuál ganó. `closedVia`
      // dice QUIÉN confirmó primero (terminal o webhook) y conserva al ganador: el `paymentId` de la fila no cambia.
      const requestIds = rows.map(r => r.requestId)
      const winnerIds = rows.map(r => r.paymentId).filter((id): id is string => !!id)
      const TOPE_POR_SOLICITUD = 25
      // Codex R3 (P2): la ventana es POR SOLICITUD (`ROW_NUMBER` sobre cada `requestId`), no un tope global que una
      // solicitud con muchos intentos podía agotar dejando a otra con `attempts: []` y «completa». El recorte se declara
      // por solicitud con su conteo real (`attemptsTotal`), que sale de un `groupBy` y no de la ventana.
      const [vinculos, conteos, ganadores] = await Promise.all([
        requestIds.length
          ? prisma.$queryRaw<{ requestId: string; attemptId: string; createdAt: Date; operatorResolution: unknown }[]>`
              SELECT "requestId", "attemptId", "createdAt", "operatorResolution" FROM (
                SELECT "requestId", "attemptId", "createdAt", "operatorResolution",
                  ROW_NUMBER() OVER (PARTITION BY "requestId" ORDER BY "createdAt" ASC, "attemptId" ASC) AS rn
                FROM "TerminalPaymentAttemptLink"
                WHERE "requestId" IN (${Prisma.join(requestIds)})
              ) v WHERE rn <= ${TOPE_POR_SOLICITUD}
              ORDER BY "createdAt" ASC, "attemptId" ASC`
          : Promise.resolve([]),
        requestIds.length
          ? prisma.terminalPaymentAttemptLink.groupBy({
              by: ['requestId'],
              where: { requestId: { in: requestIds } },
              _count: { _all: true },
            })
          : Promise.resolve([]),
        winnerIds.length
          ? // Acotado por construcción: un ganador por fila listada (≤ 100); el `take` lo deja explícito para el candado estático.
            prisma.payment.findMany({
              where: { id: { in: winnerIds } },
              select: { id: true, idempotencyKey: true },
              take: winnerIds.length,
            })
          : Promise.resolve([]),
      ])
      const llaveDelGanador = new Map((ganadores ?? []).map(g => [g.id, g.idempotencyKey ?? null]))
      // Codex R2 (P2-7): el tope de vínculos por solicitud (25) no puede esconder al GANADOR — su vínculo se trae aparte
      // por llave y se funde con la lista; si la lista tocó el tope se dice (`attemptsTruncated`).
      const llavesGanadoras = [...new Set([...llaveDelGanador.values()].filter((k): k is string => !!k))]
      const vinculosDelGanador =
        llavesGanadoras.length > 0
          ? await prisma.terminalPaymentAttemptLink.findMany({
              where: { attemptId: { in: llavesGanadoras } },
              select: { requestId: true, attemptId: true, createdAt: true, operatorResolution: true },
              take: llavesGanadoras.length,
            })
          : []
      const vinculosPorSolicitud = new Map<
        string,
        { attemptId: string; linkedAt: string; operatorResolution: ReturnType<typeof proyectarDeclaracionDelCajero> }[]
      >()
      const totalPorSolicitud = new Map<string, number>()
      for (const c of (conteos ?? []) as { requestId: string; _count: { _all: number } }[]) {
        totalPorSolicitud.set(c.requestId, c._count._all)
      }
      for (const v of [...(vinculos ?? []), ...vinculosDelGanador]) {
        const lista = vinculosPorSolicitud.get(v.requestId) ?? []
        if (lista.some(x => x.attemptId === v.attemptId)) continue
        lista.push({
          attemptId: v.attemptId,
          linkedAt: new Date(v.createdAt).toISOString(),
          operatorResolution: proyectarDeclaracionDelCajero(v.operatorResolution),
        })
        vinculosPorSolicitud.set(v.requestId, lista)
      }
      const truncadas = new Set<string>()
      for (const [requestId, total] of totalPorSolicitud) {
        if (total > (vinculosPorSolicitud.get(requestId)?.length ?? 0)) truncadas.add(requestId)
      }
      // La MISMA proyección que lee el POS (§8 C.1): el operador y el cajero no pueden ver dos verdades distintas.
      const requests = rows.map(r => {
        const estado = proyectarEstado(r)
        const attempts = vinculosPorSolicitud.get(r.requestId) ?? []
        const llaveGanadora = r.paymentId ? (llaveDelGanador.get(r.paymentId) ?? null) : null
        return {
          requestId: estado.requestId,
          venueId: r.venueId,
          terminalId: estado.terminalId,
          // Traducido igual que para el POS: un FAILED/CANCELLED sin desenlace acreditado se ve UNKNOWN.
          status: estado.status,
          // El desenlace canónico: «se cobró / no se cobró / no se sabe», con QUIÉN lo acredita.
          outcome: estado.outcome,
          outcomeEvidence: estado.outcomeEvidence,
          evidenceClass: estado.evidenceClass,
          ...(estado.reconciliationRequired ? { reconciliationRequired: true } : {}),
          // Cobro simple · S1 (22-nov): la terminal sólo está ocupada mientras ESE cobro está en vuelo (la ranura del servidor).
          busy: r.status === 'PENDING' || r.status === 'SENT' || r.status === 'CANCEL_REQUESTED',
          amount: estado.amount, // PESOS
          tip: estado.tip,
          orderId: estado.orderId,
          paymentId: estado.paymentId,
          // El cliente que el POS adjuntó al cobro (null en una venta anónima). Sin esto,
          // "¿a qué cliente iba este cobro?" no es contestable desde el MCP.
          customerId: r.customerId,
          senderDevice: estado.senderDevice,
          lateResult: estado.lateResult,
          cancelDisposition: estado.cancelDisposition,
          // Una LÁPIDA de admisión (FAILED con `REJECTED_…`): el servidor rechazó el cobro ANTES de que llegara a la
          // terminal. No es un «rechazo del banco»: ninguna tarjeta se tocó. Sin esto el operador lo leería como declinada.
          failureCode: estado.failureCode,
          rejectedAtAdmission: estado.outcomeEvidence === 'REJECTED_AT_ADMISSION',
          // Ventana de confirmación (plan 16-sep): un negativo sin evidencia que llevaba ≥ 30 s se liberó por falta de
          // pruebas; queda escrito cuándo y quién lo decidió (temporizador o watchdog). Una aprobación tardía lo reabre.
          releasedAfterWindow: proyectarLiberacionPorVentana(r.resultJson),
          // S8: quién confirmó primero (terminal | webhook | null si sigue abierta o es anterior al webhook), los intentos
          // que la terminal abrió para esta solicitud y cuál de ellos ganó (sólo si su llave es uno de esos intentos).
          closedVia: (r as { closedVia?: string | null }).closedVia ?? null,
          attempts,
          winnerAttemptId: llaveGanadora && attempts.some(a => a.attemptId === llaveGanadora) ? llaveGanadora : null,
          attemptsTruncated: truncadas.has(r.requestId),
          attemptsTotal: totalPorSolicitud.get(r.requestId) ?? attempts.length,
          createdAt: r.createdAt.toISOString(),
        }
      })
      // 🔴 Pieza B/C (22-sep): las declaraciones del cajero sobre un cobro **LOCAL** —un Pago rápido, iniciado EN la
      // terminal— no tienen solicitud, así que NUNCA aparecerían en la lista de arriba. Sin esto, «el cajero declaró
      // que no se cobró» sería invisible para el MCP en exactamente los cobros que más se atascan (medido en una N86:
      // 13 de 27 intentos son locales). Se listan las de las últimas 24 h, acotadas al alcance del usuario.
      const desdeAyer = new Date(Date.now() - 24 * 60 * 60 * 1000)
      const venuesDelAlcance = where.venueId
      const localFilter = { venueId: venuesDelAlcance, createdAt: { gte: desdeAyer } }
      const localResolutionsTotal = await prisma.terminalAttemptResolution.count({ where: localFilter })
      const localResolutions = (
        await prisma.terminalAttemptResolution.findMany({
          where: localFilter,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: 25,
          skip: localResolutionsOffset,
          select: { attemptId: true, terminalId: true, venueId: true, resolution: true, createdAt: true },
        })
      ).map(r => {
        const d = (r.resolution ?? {}) as { kind?: string; by?: string; staffId?: string; acceptedAt?: string }
        return {
          attemptId: r.attemptId,
          terminalId: r.terminalId,
          venueId: r.venueId,
          // NO_INSTRUMENT_PRESENTED = «no presentó tarjeta» (gerencia); UNCHARGED_VERIFIED = el cajero revisó y no se cobró
          // (D22, 17-nov); NO_BANK_TRACE_AFTER_WINDOW = la terminal sola (ronda 20, 23-sep), donde el aviso del banco está
          // comprobado y no llegó.
          kind: d.kind ?? null,
          // Cómo se autorizó: la sesión de la terminal, el PIN de un supervisor que la elevó, o AUTOMATIC (la terminal).
          authorizedBy: d.by ?? null,
          staffId: d.staffId ?? null,
          declaredAt: d.acceptedAt ?? r.createdAt.toISOString(),
          // D22: el monto del «revisé y no se cobró» NO sale aquí a propósito: esta tool está en una tanda certificada y su
          // forma no cambia. Vive en la bitácora (`get_activity_log`, `amountPesos`/`tipPesos`).
        }
      })

      return text({
        coverage,
        count: requests.length,
        total,
        countsScope: 'page',
        hasMore: offset + limit < total,
        nextOffset: offset + limit < total ? offset + limit : null,
        localResolutionsTotal,
        localResolutionsHasMore: localResolutionsOffset + 25 < localResolutionsTotal,
        localResolutionsNextOffset: localResolutionsOffset + 25 < localResolutionsTotal ? localResolutionsOffset + 25 : null,
        busyTerminals: [...new Set(requests.filter(r => r.busy).map(r => r.terminalId))],
        // Cuenta lo que el operador VE como UNKNOWN (el status ya traducido), no el valor crudo de la columna.
        unknownCount: requests.filter(r => r.status === TerminalPaymentRequestStatus.UNKNOWN).length,
        requests,
        /**
         * Releases of LOCAL charges (started ON the terminal, with no POS request), from the last 24h: a manager's
         * "no card was presented" (kind NO_INSTRUMENT_PRESENTED), a cashier's "I checked the terminal: it was not
         * charged" (kind UNCHARGED_VERIFIED; its amount, as reported by the terminal, is in the activity log), or the terminal's own automatic release after waiting
         * for the bank notice that never came, only where that merchant's bank notices are proven to arrive
         * (kind NO_BANK_TRACE_AFTER_WINDOW, authorizedBy AUTOMATIC). They never appear under `requests` because they
         * have no request to belong to. Never a bank decline: if money shows up later for that attempt, the money wins
         * and the release is kept as the contradiction it is.
         */
        localResolutions,
      })
    },
  )

  server.tool(
    'release_terminal_payment',
    'Review a terminal charge that has an UNKNOWN result and reconcile it with its exact recorded payment when available. A charge in doubt does not hold the terminal: it can take other sales. Only that order waits, and the system settles it on its own in about a minute. By DEFAULT only PREVIEWS amount, age and order; confirm:true requests reconciliation. Avoqado support (superadmin) can pass slotOnly:true with a reason to stop waiting for the terminal, never to free the sale. Requires tpv:update and a write-capable connection.',
    {
      venueId: z.string().describe('Venue that owns the terminal (must be in your scope)'),
      requestId: z.string().min(1).describe('The stuck charge (status UNKNOWN) from terminal_payment_requests'),
      // A6 · fix 1: la misma regla que la ruta REST de superadmin — se mide RECORTADO.
      reason: z.string().trim().min(3).max(300).optional().describe('Why you are releasing it (e.g. "la PAX se reinició y no cobró")'),
      confirm: z.boolean().optional().describe('Must be true to actually release; without it you get a preview'),
      verifiedUncharged: z
        .boolean()
        .optional()
        .describe(
          'Una PERSONA miró la pantalla de la terminal y confirma que ese cobro NO pasó. Es testimonio de un operador, ' +
            'nunca evidencia del procesador: libera la venta, queda auditado con su nombre, y si el dinero ' +
            'aparece después el registro manda sobre la declaración. Sólo úsalo si alguien lo revisó de verdad.',
        ),
      slotOnly: z
        .boolean()
        .optional()
        .describe(
          'Sólo soporte de Avoqado: deja de esperar la respuesta de la terminal en un cobro con resultado UNKNOWN. La venta sigue ' +
            'bloqueada hasta que el sistema decide si se cobró (alrededor de un minuto). Si su pago ya está registrado y se puede ' +
            'identificar como el de ese cobro, queda como cobrado; si no, o con otra señal de dinero, sigue sin confirmar. Pide reason y confirm:true.',
        ),
    },
    async ({ venueId, requestId, reason, confirm, verifiedUncharged, slotOnly }) => {
      const where = guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      // Same bar as the tablet's manager button: `tpv:update` (MANAGER+). NOT `payments:create`,
      // which every cashier holds — a cashier must not be able to free a slot through the MCP
      // that they cannot free from the POS.
      //
      // 🔴 18-sep: la SIMETRÍA con el POS se conserva, y por eso el permiso ahora depende de la acción. Desde el
      // POS el cajero ya puede DECLARAR que un cobro no pasó (`payments:reconcile-uncharged`), pero sigue sin poder
      // liberar una terminal a secas. Aquí igual: la declaración pide su permiso, la liberación pide el de gerencia.
      guard.requirePermission(verifiedUncharged ? 'payments:reconcile-uncharged' : 'tpv:update', venueId)
      // 🔴 Freeing a terminal lets the cashier charge again on it: a read-only token must never do it.
      requireWriteScopeAlways(scope, 'tpv:update', 'cierra las sesiones abiertas de una terminal')
      // A6 · S6: soltar SÓLO la terminal es de soporte. `scope.isSuperAdmin` lo resuelve el servidor con la sesión, no un argumento.
      const motivo = reason?.trim()
      if (slotOnly) {
        if (!scope.isSuperAdmin) return text({ ok: false, error: 'Soltar sólo la terminal es una acción de soporte de Avoqado.' })
        if (verifiedUncharged) return text({ ok: false, error: 'Elige una: declarar que no se cobró, o soltar sólo la terminal.' })
        if (!motivo) return text({ ok: false, error: 'Falta el motivo: queda en la bitácora con tu nombre.' })
      }

      const row = await prisma.terminalPaymentRequest.findFirst({
        where: { requestId, ...where },
        select: {
          id: true,
          status: true,
          terminalId: true,
          amountCents: true,
          tipCents: true,
          orderId: true,
          senderDevice: true,
          createdAt: true,
          terminalReturnedAt: true,
          // 🔴 Los cuatro que `desenlaceCanonico` necesita. Sin ellos COMPILA igual (son opcionales en su tipo) y
          // clasifica MAL: una lápida se leería como «sin desenlace». Hay prueba de la FORMA de esta consulta.
          failureCode: true,
          cancelDisposition: true,
          paymentId: true,
          resultJson: true,
        },
      })
      // Se vio «no hay registro» y al confirmar ya llegó, o al revés: es otra cosa. El importe, la terminal y la cuenta de una fila no cambian.
      const otro = cayoEnOtro(row?.id ?? null)
      if (otro) return otro
      const porque = motivo ? [`Motivo: «${motivo}».`] : []
      // 🔴 A5 · E3: con la declaración, una solicitud SIN fila (el POST del POS nunca llegó) ya no rebota aquí: pasa al núcleo,
      // que autoriza primero y deja la lápida «no se cobró» si la llave es de un POS. El permiso y `confirm` son los mismos.
      if (!row && verifiedUncharged) {
        if (!confirm) {
          return text({
            ok: false,
            requiresConfirmation: true,
            message: [
              `De ese cobro no hay registro: el punto de venta lo quiso mandar a la terminal y nunca llegó, así que no se sabe de cuánto era ni de qué cuenta.`,
              'Vas a DECLARAR que alguien miró la terminal y no se cobró: queda una constancia a tu nombre y la venta se puede volver a cobrar.',
              'Si aparece cualquier señal de que sí se cobró, no se registra.',
              ...porque,
            ].join(' '),
            instruction: PREGUNTA_SI_SE_REVISO,
          })
        }
        const r = await terminalPaymentService.releaseUnknownRequest({
          requestId,
          venueId,
          actor: { staffId: scope.staffId, source: 'MCP' },
          reason: reason ?? 'Declarada desde el MCP',
          declaration: { requestId, resolutionId: randomUUID(), statement: 'UNCHARGED_VERIFIED' as const, statementVersion: 1 as const },
        })
        // La auditoría apunta a la fila que QUEDÓ (como la otra rama, `row.id`) y sólo dice «lápida» si lo es: si la admisión del
        // POST ganó la llave, el núcleo siguió el camino normal sobre SU fila.
        const quedo = await prisma.terminalPaymentRequest.findFirst({
          where: { requestId, ...where },
          select: { id: true, resultJson: true },
        })
        const sobre = quedo?.resultJson
        const esLapida =
          !!sobre && typeof sobre === 'object' && !Array.isArray(sobre) && (sobre as Record<string, unknown>).tombstone === true
        await auditMcpWrite(scope, {
          action: 'TERMINAL_PAYMENT_RELEASE_MCP',
          entity: 'TerminalPaymentRequest',
          entityId: quedo?.id ?? requestId,
          venueId,
          data: { requestId, released: r.released, status: r.status, reason: reason ?? null, tombstone: esLapida },
        })
        return text({
          ok: r.released,
          released: r.released,
          status: r.status,
          message: r.released
            ? 'Quedó registrado que ese cobro no pasó. La venta ya puede volver a cobrarse.'
            : 'No se registró: el servidor encontró señales de ese cobro. Consulta su resultado antes de volver a cobrar.',
        })
      }
      if (!row) return text({ ok: false, error: 'No encontré ese cobro en tus locales.' })
      // 🔴 La variante declarada se salta ESTE filtro —no el del servicio, que revalida todo— porque una fila
      // TIMED_OUT todavía incierta también aparta la terminal: son justo las legacy que hay que poder limpiar.
      if (!verifiedUncharged && row.status !== TerminalPaymentRequestStatus.UNKNOWN) {
        // Se informa TAMBIÉN el desenlace canónico: `terminal_payment_requests` muestra el status ya traducido, así
        // que sin esto una fila que ahí se ve «UNKNOWN» rebotaría aquí con «su estado es FAILED» y nadie entendería.
        const desenlace = desenlaceCanonico(row)
        // A4b (21-oct): la RANURA ya se soltó (el reloj de 20 min, soporte o el cese acreditado por la terminal), pero la VENTA
        // sigue en duda. Se dice eso, nunca «no se cobró» ni «no está atorado».
        if (desenlace.outcome === 'UNRESOLVED' && fueSoltadaPorPolitica(row)) {
          return text({
            ok: false,
            status: row.status,
            outcome: desenlace.outcome,
            slotHeld: false,
            error:
              'La terminal ya está libre: puede cobrar otras ventas. Esa venta sigue pendiente de confirmar si se cobró: si alguien ' +
              'revisó la terminal, decláralo con verifiedUncharged:true; si aparece el pago, se concilia solo.',
          })
        }
        return text({
          ok: false,
          status: row.status,
          outcome: desenlace.outcome,
          outcomeEvidence: desenlace.outcomeEvidence,
          error: YA_SE_SABE[desenlace.outcome],
        })
      }

      const ageMinutes = Math.floor((Date.now() - row.createdAt.getTime()) / 60_000)
      const [aparato, orden] = await Promise.all([
        prisma.terminal.findFirst({
          where: {
            ...where,
            serialNumber: { in: formasGuardadasDeLaSerie(normalizeTerminalSerialNumber(row.terminalId, TerminalType.TPV_ANDROID)) },
          },
          select: { name: true },
        }),
        row.orderId ? prisma.order.findFirst({ where: { ...where, id: row.orderId }, select: { orderNumber: true } }) : null,
      ])
      const terminal = `la terminal «${aparato?.name ?? row.terminalId}»`
      const cuenta = orden ? `la cuenta ${orden.orderNumber}` : null
      if (!confirm) {
        const propina = row.tipCents ? ` más ${formatoPesos(row.tipCents / 100)} de propina` : ''
        const cobro = `cobro de ${formatoPesos(row.amountCents / 100)}${propina}${cuenta ? ` de ${cuenta}` : ''}`
        const hace = ageMinutes === 1 ? '1 minuto' : `${ageMinutes} minutos`
        return text({
          ok: false,
          requiresConfirmation: true,
          terminalId: row.terminalId,
          amount: row.amountCents / 100, // PESOS
          tip: row.tipCents / 100,
          orderId: row.orderId,
          senderDevice: row.senderDevice,
          ageMinutes,
          terminalReturnedAt: row.terminalReturnedAt?.toISOString() ?? null,
          message: (slotOnly
            ? [
                `Se deja de esperar a ${terminal} por su ${cobro}, de hace ${hace}: ese cobro queda sin confirmar.`,
                `En alrededor de un minuto el sistema decide solo si se cobró${cuenta ? `; hasta entonces ${cuenta} no se puede volver a cobrar` : ''}.`,
                'La terminal no estaba apartada: puede cobrar otras ventas.',
                'Si su pago ya está registrado y se puede identificar como el de ese cobro, queda como cobrado; si no se puede, o hay otra señal de que se cobró, sigue sin confirmar.',
                ...porque,
              ]
            : verifiedUncharged
              ? [
                  `Vas a DECLARAR que alguien miró ${terminal} y su ${cobro}, de hace ${hace}, no se cobró.`,
                  `Queda a tu nombre${cuenta ? `, y ${cuenta} se puede volver a cobrar` : ''}.`,
                  'Si aparece cualquier señal de que sí se cobró, no se registra.',
                  ...porque,
                ]
              : [
                  `En ${terminal} hay un ${cobro}, de hace ${hace}, sin confirmar.`,
                  'Al confirmar se busca ese pago: si aparece y es claro que es el de este cobro, queda como cobrado; si no, todo sigue igual.',
                  'Mientras tanto, no vuelvas a pasar la tarjeta.',
                ]
          ).join(' '),
          instruction: verifiedUncharged ? PREGUNTA_SI_SE_REVISO : 'Muéstrale este mensaje a la persona y espera su «sí».',
        })
      }

      const r = await terminalPaymentService.releaseUnknownRequest({
        requestId,
        venueId,
        actor: { staffId: scope.staffId, source: slotOnly ? 'SUPERADMIN' : 'MCP' },
        reason: motivo || 'Liberada desde el MCP',
        ...(verifiedUncharged
          ? {
              declaration: {
                requestId,
                resolutionId: randomUUID(),
                statement: 'UNCHARGED_VERIFIED' as const,
                statementVersion: 1 as const,
              },
            }
          : {}),
      })
      // The service writes its own ActivityLog; this adds the trace that it came through the MCP.
      await auditMcpWrite(scope, {
        action: 'TERMINAL_PAYMENT_RELEASE_MCP',
        entity: 'TerminalPaymentRequest',
        entityId: row.id,
        venueId,
        data: { requestId, released: r.released, status: r.status, reason: reason ?? null, slotOnly: Boolean(slotOnly) },
      })
      if (r.released) {
        return text({
          ok: true,
          released: true,
          status: r.status,
          message: slotOnly
            ? `Ya no se espera a ${terminal}: ese cobro sigue sin confirmar${cuenta ? ` y ${cuenta} todavía no se puede volver a cobrar` : ''}. En alrededor de un minuto el sistema decide solo.`
            : `Quedó registrado que no se cobró${cuenta ? `: ${cuenta} se puede volver a cobrar` : ''}.`,
        })
      }
      if (r.heldByMoneyEvidence) {
        return text({
          ok: false,
          released: false,
          status: r.status,
          message:
            'No cambió nada: ese cobro dejó rastro de dinero (aviso del banco, un pago ligado o la terminal dice que cobró). No vuelvas a cobrar hasta conciliarlo.',
        })
      }
      if (r.status === TerminalPaymentRequestStatus.COMPLETED) {
        return text({
          ok: false,
          released: false,
          status: r.status,
          paymentId: r.paymentId,
          message: `Ese cobro sí pasó: quedó como cobrado${cuenta ? ` en ${cuenta}. Revisa que no se haya pagado dos veces` : ''}.`,
        })
      }
      if (r.pagoSinLigar) {
        return text({
          ok: false,
          released: false,
          status: r.status,
          message: `Apareció un pago de ese cobro, pero no coincide y no se pudo ligar: sigue sin confirmar. No vuelvas a cobrar${cuenta ? ` ${cuenta}` : ''} hasta que Avoqado lo revise.`,
        })
      }
      return text({
        ok: false,
        released: false,
        status: r.status,
        message:
          'No cambió nada: todavía no se encuentra un pago que se pueda identificar como el de ese cobro. No vuelvas a pasar la tarjeta; consúltalo otra vez en un minuto.',
      })
    },
  )

  server.tool(
    'set_terminal_payment_strict_mode',
    'Enciende o apaga, en UN local, el régimen estricto de desenlaces del cobro remoto (la tablet manda el cobro a la terminal). Apagado —el valor de fábrica— una terminal sólo queda reservada mientras el cobro está en vuelo o su resultado es desconocido. Encendido, además queda reservada cuando la terminal contestó algo que NO acredita si cobró o no. Se enciende SÓLO cuando todas las terminales de ese local ya tienen la versión que manda esa evidencia: encenderlo antes deja terminales reservadas sin forma de liberarlas. Las solicitudes anteriores al momento de encenderlo NUNCA se ven afectadas. Apagar revierte al instante. Por DEFECTO sólo muestra una vista previa; confirm:true aplica. Requiere tpv:update y una conexión con permiso de escritura.',
    {
      venueId: z.string().describe('Local a encender o apagar (debe estar en tu alcance)'),
      enabled: z.boolean().describe('true = encender el régimen estricto desde ahora; false = apagarlo'),
      reason: z.string().min(3).max(300).optional().describe('Por qué (p. ej. "las 3 terminales ya están en 2.9.3")'),
      confirm: z.boolean().optional().describe('Debe ser true para aplicarlo; sin esto sólo obtienes una vista previa'),
    },
    async ({ venueId, enabled, reason, confirm }) => {
      // 🔴 `venueFilter` se llama por su EFECTO (lanza `ScopeError` si el venue no es tuyo), NO por su valor:
      // devuelve `{ venueId: { in: [...] } }`, que sirve para las tablas que tienen columna `venueId` — y `Venue`
      // no la tiene, su llave es `id`. Pasárselo a `prisma.venue.findFirst` lanzaba un error de validación de
      // Prisma SIEMPRE: la tool no habría funcionado ni una vez. Lo encontró el QA end-to-end del 11-sep, no las
      // pruebas, porque esta tool no tenía ninguna. Mismo patrón que el resto del MCP (`venues.ts:64`).
      guard.venueFilter(venueId)
      // 🔴 SUPERADMIN, no `tpv:update` (P2 de la auditoría de Codex, 11-sep). `tpv:update` lo tiene MANAGER
      // (`permissions.ts:1019`), y esto NO es una operación del venue: es la palanca con la que Avoqado migra
      // terminal por terminal. La comparación con `release_terminal_payment` era mía y era mala — aquélla exige
      // EVIDENCIA de un cobro concreto; apagar el interruptor no exige ninguna y retira protección de golpe.
      if (!scope.isSuperAdmin) {
        return text({
          ok: false,
          error:
            'Sólo Avoqado puede cambiar el régimen de desenlaces del cobro remoto. Es parte de la migración de las terminales, no un ajuste del negocio.',
        })
      }
      guard.requirePermission('tpv:update', venueId)
      // 🔴 Cambia si una terminal puede cobrar: un token de sólo lectura no puede tocarlo.
      requireWriteScopeAlways(scope, 'tpv:update', 'cambia el régimen de desenlaces del cobro remoto')

      const venue = await prisma.venue.findFirst({
        where: { id: venueId },
        select: { id: true, name: true, terminalPaymentStrictSince: true, terminalPaymentStrictEnabled: true },
      })
      if (!venue) return text({ ok: false, error: 'No encontré ese local en tu alcance.' })

      const estabaEncendido = venue.terminalPaymentStrictEnabled
      if (estabaEncendido === enabled) {
        return text({
          ok: true,
          changed: false,
          enabled: estabaEncendido,
          since: venue.terminalPaymentStrictSince?.toISOString() ?? null,
          message: enabled
            ? `${venue.name} ya está en régimen estricto desde ${venue.terminalPaymentStrictSince?.toISOString()}. No cambié nada.`
            : `${venue.name} ya está en el régimen de fábrica. No cambié nada.`,
        })
      }

      // 🔴 El corte se CONSERVA al apagar, así que reencender no desplaza la frontera ni deja descubierto el
      // periodo que ya estaba protegido (P1-3 de Codex). Sólo la PRIMERA vez se fija en `ahora`.
      // 🔴 `esPrimeraVez` importa para no MENTIR en la vista previa (P3-5 de la auditoría de Fable, 11-sep):
      // cuando no hay corte previo, el de verdad es el instante del `confirm`, no el de la vista previa. Anunciar
      // una fecha concreta que luego cambia es la misma familia de defecto que la vista previa que contaba mal.
      const esPrimeraVez = venue.terminalPaymentStrictSince === null
      const corte = venue.terminalPaymentStrictSince ?? new Date()

      // 🔴 La vista previa dice la verdad, que no es la que yo había escrito (P2-6 de Codex). Mi versión contaba
      // la diferencia entre regímenes SIN aplicar el corte, así que anunciaba cientos de reservas nuevas que el
      // propio corte excluye. Los dos números que de verdad importan:
      //  · `quedaranReservadas`  — las que SÍ van a bloquear: sin desenlace Y nacidas desde el corte.
      //  · `sinCubrirPorElCorte` — las que NO va a cubrir por ser anteriores; encender no protege el pasado, y
      //    ésas siguen necesitando conciliación (B). Callarlo daba una sensación falsa de «ya está protegido».
      const [quedaranReservadas, sinCubrirPorElCorte] = enabled
        ? await Promise.all([
            prisma.terminalPaymentRequest.count({ where: { venueId, createdAt: { gte: corte }, ...SOLO_BLOQUEA_EN_ESTRICTO } }),
            prisma.terminalPaymentRequest.count({ where: { venueId, createdAt: { lt: corte }, ...SOLO_BLOQUEA_EN_ESTRICTO } }),
          ])
        : [0, 0]
      // Al APAGAR, el número honesto es cuántas protecciones se RETIRAN (mi versión forzaba 0 y no decía nada).
      const protegidasQueSeRetiran =
        !enabled && venue.terminalPaymentStrictSince
          ? await prisma.terminalPaymentRequest.count({
              where: { venueId, createdAt: { gte: venue.terminalPaymentStrictSince }, ...SOLO_BLOQUEA_EN_ESTRICTO },
            })
          : 0

      if (!confirm) {
        return text({
          ok: false,
          requiresConfirmation: true,
          venue: venue.name,
          current: estabaEncendido ? 'estricto' : 'de fábrica',
          next: enabled ? 'estricto' : 'de fábrica',
          ...(esPrimeraVez ? { corte: 'se fija al confirmar' } : { corte: corte.toISOString() }),
          message: enabled
            ? `Vas a encender el régimen estricto en ${venue.name}, con corte ${esPrimeraVez ? 'en el momento en que confirmes' : `en ${corte.toISOString()} (el que ya tenía)`}. Desde ese momento, un cobro cuya terminal conteste algo que no acredite si cobró dejará esa terminal reservada hasta conciliarlo. Enciéndelo sólo si TODAS las terminales del local ya tienen la versión que manda esa evidencia. Confirma para aplicar.`
            : `Vas a apagar el régimen estricto en ${venue.name} y volver al de fábrica (reserva sólo en vuelo o resultado desconocido). El corte ${venue.terminalPaymentStrictSince?.toISOString()} se conserva, así que reencender no moverá la frontera. Confirma para aplicar.`,
          ...(enabled ? { quedaranReservadas, sinCubrirPorElCorte } : { protegidasQueSeRetiran }),
        })
      }

      // El corte de una PRIMERA activación se fija AQUÍ, al confirmar — es lo que la vista previa anunció.
      const since = enabled ? (esPrimeraVez ? new Date() : corte) : venue.terminalPaymentStrictSince
      await prisma.venue.update({
        where: { id: venueId },
        data: { terminalPaymentStrictEnabled: enabled, terminalPaymentStrictSince: since },
      })
      // Que surta efecto YA, sin esperar el refresco: apagar es la marcha atrás, y una marcha atrás
      // que tarda un minuto no sirve cuando hay terminales bloqueadas.
      await invalidarVenuesEstrictos()

      await auditMcpWrite(scope, {
        action: enabled ? 'TERMINAL_PAYMENT_STRICT_MODE_ON' : 'TERMINAL_PAYMENT_STRICT_MODE_OFF',
        entity: 'Venue',
        entityId: venueId,
        venueId,
        data: {
          since: since?.toISOString() ?? null,
          previous: venue.terminalPaymentStrictSince?.toISOString() ?? null,
          reason: reason ?? null,
        },
      })

      return text({
        ok: true,
        changed: true,
        enabled,
        since: since?.toISOString() ?? null,
        message: enabled
          ? `Régimen estricto ENCENDIDO en ${venue.name}, con corte en ${since?.toISOString()}. Los cobros anteriores a ese corte siguen rigiéndose por el de fábrica y necesitan conciliación aparte.`
          : `Régimen estricto APAGADO en ${venue.name}. Vuelve a reservar sólo en vuelo o con resultado desconocido; el corte se conserva para cuando lo reenciendas.`,
      })
    },
  )

  server.tool(
    'refund_card_on_terminal',
    'Abre en una terminal física la devolución de un cobro con TARJETA, para que alguien la confirme ahí. Es la salida cuando `issue_refund` rechaza un pago con tarjeta: esta herramienta NO devuelve el dinero — sólo deja la pantalla lista en el aparato con ese cobro cargado, y una persona pone la tarjeta y confirma. Sin `amount` se abre por todo lo que queda; con `amount`, por esa parte (hay terminales que sólo devuelven el cobro completo: ahí no se abre y te lo dice). Cuando el dinero se mueve, la TPV registra el reembolso sola. La terminal debe estar conectada y NO estar a media venta. Identifica el cobro por su paymentId (de list_payments) y la terminal por su id/serie (de list_devices). Si el negocio tiene prendido «Sólo saldo a favor», la devolución a tarjeta se rechaza con el código STORE_CREDIT_ONLY (el dinero no sale a la tarjeta: se devuelve como saldo a favor desde el POS) salvo que pases storeCreditOnlyException con la excepción que el cliente invoca: DEFECTIVE (producto defectuoso), ACCIDENTAL_CHARGE (cobro por error), FRAUDULENT_CHARGE (cobro fraudulento) o CANCELLED_ORDER (cuenta cancelada). Requiere payments:refund.',
    {
      venueId: z.string().describe('Venue dueño del cobro y de la terminal (debe estar en tu alcance)'),
      paymentId: z.string().min(1).describe('El id del cobro con tarjeta a devolver (de list_payments)'),
      terminalId: z.string().min(1).describe('Serie o id de la terminal donde se abrirá la devolución (de list_devices)'),
      amount: z
        .number()
        .positive()
        .multipleOf(0.01)
        .optional()
        .describe('Cuánto devolver, en pesos y con la propina incluida (50 = $50.00). Sin él, todo lo que queda del cobro'),
      reason: z.string().optional().describe('Motivo, para que el cajero vea en la terminal por qué se le pidió'),
      storeCreditOnlyException: z
        .enum(['DEFECTIVE', 'ACCIDENTAL_CHARGE', 'FRAUDULENT_CHARGE', 'CANCELLED_ORDER'])
        .optional()
        .describe('Sólo con «Sólo saldo a favor» prendido: la excepción que deja devolver a la tarjeta (los mismos 4 valores que el POS)'),
      confirm: z.boolean().optional().describe('Debe ser true para mandarlo de verdad; sin esto sólo obtienes una vista previa'),
    },
    async ({ venueId, paymentId, terminalId, amount, reason, storeCreditOnlyException, confirm }) => {
      const base = guard.venueFilter(venueId) // lanza ScopeError si el venue no es tuyo
      guard.requirePermission('payments:refund', venueId)
      const amountCents = amount === undefined ? undefined : Math.round(amount * 100)

      const payment = await prisma.payment.findFirst({
        where: { id: paymentId, ...base },
        select: {
          id: true,
          venueId: true,
          orderId: true,
          status: true,
          method: true,
          source: true,
          amount: true,
          tipAmount: true,
          processorData: true,
          maskedPan: true,
          order: { select: CUENTA_CON_DUENA },
        },
      })
      if (!payment) return text({ ok: false, error: 'No encontré ese cobro en tus locales.' })

      const processorData = (payment.processorData ?? {}) as { refundedAmount?: number | string; last4?: string }
      // Con dos tarjetas en la misma cuenta, su terminación es lo que dice cuál.
      const terminacion = [processorData.last4, payment.maskedPan].map(t => /\d{4}$/.exec(t ?? '')?.[0]).find(Boolean)
      const target = resolveTerminalRefundTarget(
        {
          id: payment.id,
          venueId: payment.venueId,
          status: payment.status,
          method: payment.method,
          source: payment.source,
          amount: Number(payment.amount),
          tipAmount: Number(payment.tipAmount),
          refundedAmount: Number(processorData.refundedAmount ?? 0),
        },
        venueId,
      )
      if (!target.eligible) return text({ ok: false, reason: target.reason, error: target.message })
      // A2 del cierre (r1): la vista previa evalúa la MISMA regla que la confirmación (una venta de tarjetas de regalo pagada sólo se
      // devuelve con su cancelación iniciada): nunca promete «ABRIRÁ» lo que el confirm va a rechazar.
      let apagan: string | null
      try {
        apagan = await tarjetasQueSeApagan(venueId, payment.orderId)
      } catch (error) {
        if (error instanceof GiftCardError) return text({ ok: false, code: error.code, error: error.message })
        throw error
      }

      // «Sólo saldo a favor»: la vista previa evalúa la MISMA regla que el servicio al confirmar (con código, no sólo texto).
      try {
        await exigirQueNoRijaSoloSaldoEnTerminal(venueId, storeCreditOnlyException)
      } catch (error) {
        if (error instanceof AppError && error.code === 'STORE_CREDIT_ONLY')
          return text({ ok: false, code: error.code, error: error.message })
        throw error
      }

      const targetIdentity = terminalId.trim()
      const targetDevice = await prisma.terminal.findFirst({
        where: {
          ...base,
          OR: [
            { id: targetIdentity },
            { serialNumber: { equals: targetIdentity, mode: 'insensitive' } },
            ...(!targetIdentity.toUpperCase().startsWith('AVQD-')
              ? [
                  {
                    type: TerminalType.TPV_ANDROID,
                    serialNumber: { equals: `AVQD-${targetIdentity}`, mode: 'insensitive' as const },
                  },
                ]
              : []),
          ],
        },
        select: {
          id: true,
          name: true,
          serialNumber: true,
          type: true,
          customerDisplayPresent: true,
          customerDisplayInvertible: true,
          displayModeProtocolVersion: true,
          brand: true,
          capabilitiesObservedAt: true,
        },
      })
      if (!targetDevice) {
        return text({ ok: false, code: 'DEVICE_NOT_FOUND', error: 'No encontré ese dispositivo en tu local.' })
      }

      try {
        assertDeviceActionSupported(targetDevice, { kind: 'TERMINAL_PAYMENT_REQUEST' })
      } catch (error) {
        if (error instanceof Error && 'code' in error && (error as Error & { code?: string }).code === 'DEVICE_ACTION_UNSUPPORTED') {
          return text({ ok: false, code: 'DEVICE_ACTION_UNSUPPORTED', error: error.message })
        }
        throw error
      }

      // La misma revisión del servicio al confirmar: la vista previa nunca promete «ABRIRÁ» lo que se va a rechazar (hz:15ec4b14:D7).
      try {
        if (apagan && amountCents !== undefined && amountCents < target.remainingRefundableCents) throw ventaDeTarjetasSeDevuelveCompleta()
        exigirImporteQueRespete(
          {
            amountCents,
            quedanCents: target.remainingRefundableCents,
            yaDevolvioUnaParte: Number(processorData.refundedAmount ?? 0) > 0,
          },
          targetDevice.brand,
        )
      } catch (error) {
        if (error instanceof AppError) return text({ ok: false, code: error.code, error: error.message })
        throw error
      }

      const laTerminal = targetDevice.name || targetDevice.serialNumber || terminalId
      if (!confirm) {
        const credito = await creditoAlDevolverEnCaja(prisma, { venueId, paymentId })
        siSeRepite()
        return text({
          ok: false,
          requiresConfirmation: true,
          preview: {
            paymentId,
            terminalId,
            amount: amount ?? null,
            maxRefundable: target.remainingRefundableCents / 100,
            tarjetaUltimos4: terminacion ?? null,
            reason: reason ?? null,
            excepcionSoloSaldo: storeCreditOnlyException ?? null,
          },
          message: [
            `Esto ABRIRÁ en la terminal ${laTerminal} la devolución de ${laCuenta(guard, venueId, payment.order)}${terminacion ? `, pagada con la tarjeta que termina en ${terminacion}` : ''}, de ${amount === undefined ? `hasta ${formatoPesos(target.remainingRefundableCents / 100)}` : formatoPesos(amount)}.`,
            'Todavía no se devuelve nada: el dinero sale cuando alguien lo confirma ahí, con la tarjeta del cliente.',
            storeCreditOnlyException &&
              `Sale a la tarjeta y no como saldo a favor porque ${POR_QUE_SALE_A_LA_TARJETA[storeCreditOnlyException]}.`,
            apagan,
            BAJA_CON_LA_DEVOLUCION,
            credito && QUE_PASA_CON_EL_CREDITO[credito],
          ]
            .filter(Boolean)
            .join(' '),
        })
      }

      try {
        const result = await terminalPaymentService.requestRefundOnTerminal({
          terminalId,
          venueId,
          paymentId,
          requestedBy: scope.staffId,
          amountCents,
          reason,
          storeCreditOnlyException,
        })
        // Una terminal de una versión vieja no dice el importe: abre con todo lo que queda, o ni encuentra el cobro.
        const sinSuImporte = amountCents !== undefined && result.openedAmountCents !== amountCents
        const comoConfirmarlo =
          amountCents === result.maxRefundableCents
            ? 'Si ahí se ve el cobro y el reembolso dice ese importe, se puede confirmar. Si no, que no confirmen nada.'
            : 'Si ahí se ve el cobro, antes de confirmar hay que encender «Reembolso parcial» y escribir ese importe. Si no se ve el cobro o esa opción, que no confirmen nada.'
        return text({
          ok: result.status === 'opened',
          status: result.status,
          requestId: result.requestId,
          error: result.errorMessage,
          message:
            result.status === 'opened'
              ? [
                  sinSuImporte
                    ? `La terminal ${laTerminal} recibió la devolución, pero no confirmó los ${formatoPesos(amount!)}: su app es de una versión anterior. ${comoConfirmarlo}`
                    : amount !== undefined
                      ? `La terminal ${laTerminal} ya tiene abierta la devolución, de ${formatoPesos(amount)}.`
                      : `La terminal ${laTerminal} ya tiene abierta la devolución${result.maxRefundableCents ? `, de hasta ${formatoPesos(result.maxRefundableCents / 100)}` : ''}.`,
                  'Falta que alguien la confirme ahí: hasta entonces no se ha devuelto nada.',
                ]
                  .filter(Boolean)
                  .join(' ')
              : `No se confirmó que la devolución se abriera en la terminal ${laTerminal}. Míralo en el aparato antes de pedirla otra vez.${
                  // Una versión anterior pudo abrir con todo lo que queda, y nadie lo dijo (hz:15ec4b14:D7).
                  amount !== undefined ? ` Si ahí está abierta, que la confirmen sólo si dice ${formatoPesos(amount)}.` : ''
                }`,
        })
      } catch (error) {
        // A2 del cierre (r1): el rechazo de negocio (la regla de tarjetas de regalo) llega con su `code`, como en la ruta del POS.
        const code = error instanceof AppError ? error.code : undefined
        return text({ ok: false, ...(code ? { code } : {}), error: error instanceof Error ? error.message : 'Error desconocido' })
      }
    },
  )
}
