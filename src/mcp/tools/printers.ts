/**
 * PRINT_STATIONS — MCP read tools (feature gratis/core, sin plan gate).
 *
 * Lectura (list_printers · list_print_stations · print_routing_preview · list_kitchen_tickets · list_unprinted_kitchen_tickets) + DOS escrituras, en 2
 * pasos (invariante MCP #4): la casilla de pantalla de cocina (set_print_station_kitchen_display), con la MISMA puerta
 * que el dashboard (sólo Avoqado hasta la fase 3.6; después, dueños con Pro), y crear una estación «No lleva comanda»
 * (create_no_comanda_print_station, plan 2026-11-10). El resto de la configuración se hace desde el dashboard.
 * Todo scoped al venue del operador (guard.venueFilter) + requirePermission('printers:read').
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { ForbiddenError } from '@/errors/AppError'
import { PANTALLA_ABIERTA_A_CLIENTES } from '@/services/kds/kitchenDisplayRelease'
import { countKdsOrders, listKdsOrders } from '@/services/mobile/kds.mobile.service'
import {
  createStation,
  getGateway,
  getRouting,
  KITCHEN_DISPLAY_NOT_READY_NOTICE,
  listPrinters,
  listStations,
  previewRouting,
  setKitchenDisplay,
  exigirPantallaPosible,
} from '@/services/dashboard/printStation.dashboard.service'
import { getKitchenPendingAlerts } from '@/services/printing/kitchenPending.service'
import { auditMcpWrite } from '../audit'
import { createGuard } from '../guard'
import { requireWriteScopeAlways } from '../requireWriteScopeAlways'
import { noSePuede, text } from '../respond'
import type { McpScope } from '../scope'

/**
 * Aviso para conexiones de CLIENTE: sin rutas internas del repo (el catálogo y las respuestas los lee
 * cualquier cliente conectado). La versión con la ruta del spec es sólo para el equipo de Avoqado.
 */
const AVISO_PANTALLA_PARA_CLIENTES =
  'La pantalla de cocina todavía no está lista para clientes. Por ahora sólo el equipo de Avoqado puede activarla.'

/** La nota de `list_print_stations`: las categorías «Sólo vale» (su área no manda comanda) no cuentan como sin ruta. */
function notaDeRuteo(routing: {
  hasDefault: boolean
  unroutedCategories: number
  areaTicketOnlyUnrouted?: number
  areasWithoutComanda?: Array<{ name: string }>
}): string | undefined {
  const soloVale = routing.areaTicketOnlyUnrouted ?? 0
  const pendientes = routing.unroutedCategories - soloVale
  const areas = routing.areasWithoutComanda?.map(a => a.name).join(', ')
  // Codex r2 #3 y r3: con el mismo límite que dice el DASHBOARD (se puede cobrar sin vale; la cascada de rutas sigue).
  const aparte =
    soloVale > 0
      ? ` Otras ${soloVale} son de ${areas}, que sólo sacan vale (sin comanda): al emitir no necesitan estación. Si uno de sus productos se cobra sin vale (desde Mesas, al dividir una cuenta o en otro aparato), su comanda va a la estación del producto o de su categoría; si ninguna tiene, sale marcada "SIN ESTACIÓN".`
      : ''
  if (!routing.hasDefault && pendientes > 0) {
    return `${pendientes} categoría(s) sin ruta y sin estación default: sus productos imprimirían una comanda marcada "SIN ESTACIÓN". Asigna una estación o marca un default.${aparte}`
  }
  return aparte ? aparte.trim() : undefined
}

export function registerPrinterTools(server: McpServer, scope: McpScope): void {
  // Con la puerta abierta (1-nov) no hay aviso: decir «todavía no está lista» sería falso.
  const avisoPantalla = PANTALLA_ABIERTA_A_CLIENTES
    ? undefined
    : scope.isSuperAdmin
      ? KITCHEN_DISPLAY_NOT_READY_NOTICE
      : AVISO_PANTALLA_PARA_CLIENTES
  const guard = createGuard(scope)

  server.tool(
    'list_printers',
    "List the physical printers of a venue (PRINT_STATIONS) plus its print gateway (the single always-on device that owns the printers on the LAN). Shows each printer's name, connection type, address, paper width, charset and last known status. paperWidthMm is 58, 80, or 72 = an 80mm roll whose head prints only 42 columns (512 dots, common on 180-dpi printers like Bixolon): set as 80 those print overlapped. charset picks the accent table: CP858 = normal; PC850 or PC437 = printers that ignore the normal table and print accents as odd symbols. Connection type POS_INTERNAL means the POS device's own built-in printer (Sunmi): it has NO address and each ticket prints on the device that charged the sale. Also returns leftMarginChars: how many character columns the POS shifts printing to the right (ESC/POS `GS L`), which is how a narrow 58mm roll mounted with adapters inside an 80mm print head is kept on the paper — 0 means no shift, and a non-zero value on an 80mm printer means someone calibrated it for a narrow roll. Network printers may change IP on their own (DHCP): the POS finds the printer again on the LAN and updates its address here automatically (audited as PRINTER_ADDRESS_AUTO_UPDATED). stableKey is the identity the POS learned for it — 'mac:…' (its hardware address) or 'mdns:…' (the name it announces) — and is what lets the POS tell two identical printers apart; empty means not learned yet. Each POS prints DIRECTLY to the printer address; the gateway address is NOT used to print, so a stale gateway address does not stop comandas. Read-only — requires printers:read.",
    {
      venueId: z.string().describe('Venue to inspect (must be in your scope)'),
    },
    async ({ venueId }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('printers:read', venueId)
      const [printers, gateway] = await Promise.all([listPrinters(venueId), getGateway(venueId)])
      return text({
        ok: true,
        gateway: gateway
          ? { terminalId: gateway.terminalId, address: gateway.address, active: gateway.active, lastHeartbeat: gateway.lastHeartbeat }
          : null,
        printers,
        nota: gateway
          ? undefined
          : 'Este venue no tiene un gateway de impresión designado. No afecta la impresión (cada POS imprime directo a la impresora); sólo define qué aparato reporta el historial de comandas.',
      })
    },
  )

  server.tool(
    'list_print_stations',
    'List the print stations of a venue (e.g. Cocina, Barra) with their assigned printer and which one is the default fallback (PRINT_STATIONS). Also returns how many menu categories have NO route AND no default (they would print a marked "SIN ESTACIÓN" ticket). Read-only — requires printers:read.',
    {
      venueId: z.string().describe('Venue to inspect (must be in your scope)'),
    },
    async ({ venueId }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('printers:read', venueId)
      const [stations, routing] = await Promise.all([listStations(venueId), getRouting(venueId, { section: 'summary' })])
      return text({
        ok: true,
        stations: stations.map(s => ({
          id: s.id,
          name: s.name,
          printer: s.printer
            ? { id: s.printer.id, name: s.printer.name, active: s.printer.active, lastStatus: s.printer.lastStatus }
            : null,
          copies: s.copies,
          isDefault: s.isDefault,
          active: s.active,
          hasKitchenDisplay: s.hasKitchenDisplay,
        })),
        hasDefault: routing.hasDefault,
        unroutedCategories: routing.unroutedCategories,
        // Aparatos claros: las «sin ruta» de áreas de vales sin comanda (sólo sacan vale) no son un problema.
        areaTicketOnlyUnrouted: routing.areaTicketOnlyUnrouted,
        areasWithoutComanda: routing.areasWithoutComanda?.map(a => a.name),
        pantallaDeCocina: stations.some(s => s.hasKitchenDisplay) ? avisoPantalla : undefined,
        nota: notaDeRuteo(routing),
      })
    },
  )

  server.tool(
    'print_routing_preview',
    'Simulate where a set of products would print for a venue (PRINT_STATIONS) — same routing engine the POS uses. Give product ids (from list_menu) and quantities; get back one ticket per station with only its items ("estos 2 tacos → Cocina, esta cerveza → Barra"). Read-only — requires printers:read.',
    {
      venueId: z.string().describe('Venue to simulate (must be in your scope)'),
      items: z
        .array(z.object({ productId: z.string().describe('Product id (see list_menu)'), quantity: z.number().int().min(1) }))
        .min(1)
        .describe('Products + quantities to route'),
    },
    async ({ venueId, items }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('printers:read', venueId)
      const result = await previewRouting(venueId, { items })
      return text({
        ok: true,
        ...result,
        nota: result.unrouted
          ? 'Al menos un producto no tiene ruta ni estación default: imprimiría una comanda marcada "SIN ESTACIÓN".'
          : undefined,
      })
    },
  )

  server.tool(
    'set_print_station_kitchen_display',
    'Turn ON/OFF "Se atiende con pantalla de cocina" (kitchen display) for ONE print station. While NO active station of the venue has it, sales do NOT create kitchen-display tickets (the printed kitchen ticket is unaffected). Until the kitchen display passes its quality gate only Avoqado staff (superadmin) may turn it ON; after release, owners with the Pro plan and printers:manage can. Turning OFF is always allowed. Two steps: the first call only previews; call again with confirm:true to save.',
    {
      venueId: z.string().describe('Venue (must be in your scope)'),
      stationId: z.string().describe('Print station id (see list_print_stations)'),
      enabled: z.boolean().describe('true = the station is served with a kitchen display'),
      confirm: z.boolean().optional().describe('Set true on the SECOND call to actually save'),
    },
    async ({ venueId, stationId, enabled, confirm }) => {
      guard.venueFilter(venueId)
      if (enabled && !scope.isSuperAdmin && !PANTALLA_ABIERTA_A_CLIENTES) {
        return text({ ok: false, error: 'La pantalla de cocina todavía no está disponible para clientes.', aviso: avisoPantalla })
      }
      guard.requirePermission('printers:manage', venueId)
      requireWriteScopeAlways(scope, 'printers:manage', 'decide si las ventas de este negocio crean comandas para la pantalla de cocina')

      const estacion = (await listStations(venueId)).find(s => s.id === stationId)
      if (!estacion) return text({ ok: false, error: 'Esa estación no existe en este negocio.' })

      if (!confirm) {
        const no = await noSePuede(() => exigirPantallaPosible(venueId, estacion, enabled, scope.staffId))
        if (no) return no
        return text({
          ok: false,
          requiresConfirmation: true,
          mensaje: `Vas a ${enabled ? 'PRENDER' : 'APAGAR'} la pantalla de cocina en «${estacion.name}». Vuelve a llamar con confirm:true para guardarlo.`,
          antes: { hasKitchenDisplay: estacion.hasKitchenDisplay },
          despues: { hasKitchenDisplay: enabled },
          aviso: avisoPantalla,
        })
      }

      let guardada
      try {
        guardada = await setKitchenDisplay(venueId, stationId, enabled, scope.staffId)
      } catch (error) {
        // Plan u otra regla del servicio: se explica, sin escribir ni auditar.
        if (error instanceof ForbiddenError) return text({ ok: false, error: error.message, aviso: avisoPantalla })
        throw error
      }
      await auditMcpWrite(scope, {
        action: 'PRINT_STATION_KITCHEN_DISPLAY_SET',
        entity: 'PrintStation',
        entityId: stationId,
        venueId,
        data: { enabled, previous: estacion.hasKitchenDisplay },
      })
      return text({
        ok: true,
        station: { id: guardada.id, name: guardada.name, hasKitchenDisplay: guardada.hasKitchenDisplay },
        aviso: avisoPantalla,
      })
    },
  )

  server.tool(
    'create_no_comanda_print_station',
    'Create a print station of type "No lleva comanda" (no kitchen ticket) for products that do not go to the kitchen (store, groceries) (PRINT_STATIONS). On updated POS devices, whatever is routed to it (by category or product) prints no kitchen ticket, never shows on the kitchen display and raises no "kitchen ticket did not print" warning; POS devices not yet updated keep sending the ticket. It is created without printer, packing, default or kitchen display, and its type never changes (to undo it, delete the station). Next step: assign its categories in the dashboard Routing tab. Two steps: the first call only previews; call again with confirm:true to save. Requires printers:manage.',
    {
      venueId: z.string().describe('Venue (must be in your scope)'),
      name: z.string().trim().min(1).max(60).describe('Station name, unique in the venue (e.g. "Tienda"), up to 60 characters'),
      confirm: z.boolean().optional().describe('Set true on the SECOND call to actually save'),
    },
    async ({ venueId, name, confirm }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('printers:manage', venueId)
      requireWriteScopeAlways(scope, 'printers:manage', 'crea una estación «No lleva comanda»: lo que se le asigne deja de mandar comanda')

      // `@@unique([venueId, name])`: se explica antes de que la base lo rechace.
      if ((await listStations(venueId)).some(s => s.name === name)) {
        return text({ ok: false, error: `Ya existe una estación «${name}» en este negocio. Usa otro nombre.` })
      }
      const siguiente = `Asígnale sus categorías (o productos) en la pestaña Ruteo de «Impresoras y estaciones» del DASHBOARD. Las cajas sin actualizar siguen mandando la comanda de esos productos.`

      if (!confirm) {
        return text({
          ok: false,
          requiresConfirmation: true,
          mensaje: `Vas a crear la estación «${name}» de tipo «No lleva comanda»: lo que se le asigne no imprime comanda, no sale en la pantalla de cocina y no avisa. El tipo no se cambia después (para quitarla, se borra). Vuelve a llamar con confirm:true para crearla.`,
          seCrea: { name, sendsComanda: false, impresora: null, empaque: false, predeterminada: false, pantallaDeCocina: false },
          despues: siguiente,
        })
      }

      const creada = await createStation(venueId, { name, sendsComanda: false }, scope.staffId)
      await auditMcpWrite(scope, {
        action: 'PRINT_STATION_CREATED',
        entity: 'PrintStation',
        entityId: creada.id,
        venueId,
        data: { name: creada.name, sendsComanda: false },
      })
      return text({ ok: true, station: { id: creada.id, name: creada.name, sendsComanda: creada.sendsComanda }, siguiente })
    },
  )

  server.tool(
    'list_unprinted_kitchen_tickets',
    'Which kitchen printers of a venue are NOT printing right now: one alert per station with the time of the first failure, the total and the kitchen tickets still missing (order number, table, items), as reported by each POS device. stale=true means that device stopped reporting over 10 minutes ago: it is the last thing known, not a current fact. An empty list does NOT prove every printer works: older POS versions do not report, and online or delivery orders, area vouchers and stations with no printer assigned are not included. Read-only — requires printers:read.',
    {
      venueId: z.string().describe('Venue to inspect (must be in your scope)'),
    },
    async ({ venueId }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('printers:read', venueId)
      const { alerts } = await getKitchenPendingAlerts(venueId)
      return text({
        ok: true,
        avisos: alerts.map(({ key: _key, ...a }) => a),
        nota: alerts.length
          ? undefined
          : 'Ningún aparato reporta comandas sin imprimir. Las versiones viejas del POS no reportan, así que esto no confirma que todas las impresoras funcionen.',
      })
    },
  )

  server.tool(
    'list_kitchen_tickets',
    'List the kitchen-display tickets (comandas de pantalla) of a venue, optionally for ONE station — what that kitchen screen shows right now: its own tickets plus the "Sin estación" ones, never those printed on backup paper nor those older than when its screen was turned on. Bounded to the latest 100, with the total. Read-only — requires orders:read.',
    {
      venueId: z.string().describe('Venue to inspect (must be in your scope)'),
      stationId: z.string().optional().describe('Print station id (see list_print_stations); omit for the whole venue'),
      status: z.string().optional().describe('Comma-separated statuses: NEW,PREPARING,READY,COMPLETED (default: the active ones)'),
    },
    async ({ venueId, stationId, status }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('orders:read', venueId)
      // El tablero de D17 (como lo ve una pantalla nueva): sin lo que la cocina terminó ni lo archivado.
      const [comandas, total] = await Promise.all([
        listKdsOrders(venueId, status, stationId, undefined, true),
        countKdsOrders(venueId, status, stationId, true),
      ])
      return text({
        ok: true,
        total,
        devueltas: comandas.length,
        comandas: comandas.map(c => ({
          id: c.id,
          folio: c.orderNumber,
          status: c.status,
          tipo: c.orderType,
          mesa: c.tableNumber ?? null,
          renglones: c.items.length,
          // D15: los anulados en la caja (y los retirados por la plataforma) siguen en la comanda, marcados; no son trabajo.
          renglonesAnulados: c.items.filter(i => i.removedAt).length,
          tiempos: [...new Set(c.items.map(i => i.course).filter((t): t is string => Boolean(t)))],
          creada: c.createdAt,
        })),
      })
    },
  )
}
