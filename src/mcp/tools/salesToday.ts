import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { PERMISO_VENTAS_DE_HOY, PERMISOS_PARA_VENTAS_DE_HOY, ventasDeHoy } from '@/services/dashboard/ventasDeHoy.service'
import { createGuard } from '../guard'
import { text } from '../respond'
import type { McpScope } from '../scope'

/** Lo de hoy, para quien sólo puede ver hoy (hz:e255fb63:D1, fase 6). Catálogo libre. */
export function registerSalesTodayTools(server: McpServer, scope: McpScope) {
  const guard = createGuard(scope)
  server.tool(
    'sales_today',
    'Money collected TODAY in one venue you can access, and only today (venue business day, 4:00 am to 4:00 am): total collected, number of charges, refunds and the amount per payment method. Use it for people whose role can only see today; it takes no dates. "cobrado" is the sum of the payment methods, tips included and refunds already subtracted, before card fees, so it can be higher than "net collected" in the Sales Summary, and negative when more was refunded than charged. Money in pesos. Pass venueId.',
    { venueId: z.string().describe('Venue (must be in your scope)') },
    async ({ venueId }) => {
      guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      // Basta uno de los tres; sin ninguno, la negación queda con el nombre de la casilla de hoy.
      guard.requirePermission(PERMISOS_PARA_VENTAS_DE_HOY.find(p => guard.tienePermiso(p, venueId)) ?? PERMISO_VENTAS_DE_HOY, venueId)
      return text({ venueId, ...(await ventasDeHoy(venueId)) })
    },
  )
}
