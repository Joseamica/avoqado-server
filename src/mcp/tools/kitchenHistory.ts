/** Historial de comandas de cocina (hz:nube0000:na45839e): la misma lectura del DASHBOARD, dicha en texto. Sólo /mcp libre. */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { formatInTimeZone } from 'date-fns-tz'
import { z } from 'zod'
import { venueHasFeatureAccess } from '@/services/access/basePlan.service'
import { leerHistorialDeCocina } from '@/services/dashboard/historialDeCocina.service'
import { formatDuration } from '@/services/google-calendar/event-body.service'
import prisma from '@/utils/prismaClient'
import { createGuard } from '../guard'
import { fraseDelCandado } from '../planGate'
import { text } from '../respond'
import type { McpScope } from '../scope'

/** `null` = no se sabe; nunca «0 min». */
function duracion(segundos: number | null): string | null {
  if (segundos == null) return null
  return segundos < 60 ? 'menos de 1 min' : formatDuration(Math.round(segundos / 60))
}

export function registerKitchenHistoryTools(server: McpServer, scope: McpScope) {
  const guard = createGuard(scope)

  server.tool(
    'kitchen_ticket_history',
    'Kitchen ticket history of a venue you can access: when each ticket entered the kitchen, when it and each of its items were ready, how long they took, totals for the period and tiempoTipico, newest first. For what a kitchen screen shows right now use list_kitchen_tickets. Answers "¿a qué hora salió la comanda de la mesa 5?" / "¿cuánto se está tardando la cocina?". Status (estado): LISTA = marked ready; EN_COCINA = still pending, from today; SIN_MARCAR = it is from an earlier day and is not marked ready, so its time is unknown; EN_PAPEL = the kitchen display did not answer, so the POS printed it on paper; nobody finished marking it on the display, so its ready time is unknown; CANCELADA = everything in it, or its whole order, was cancelled (items the kitchen had already marked keep their time). "De golpe" (deGolpe) = 5 or more tickets of the same station marked ready within seconds of each other, so those times do not tell how long the kitchen took and do not count for the typical time. A "lista" time is when someone tapped it on the kitchen screen, not necessarily when the food left. A null duration means it is not known, not zero. A LISTA ticket can have both times and a null duracion: the ticket as a whole could not be measured, usually because something was held and released later; do not subtract its times, use each item\'s duracion. An item\'s empezo is when it was released or reopened after being cancelled; for a ready item, null = since the ticket entered. An item\'s tiempo is its service course (e.g. "Segundo tiempo"), not a duration. tiempoTipico is the median (not the average) of the measurable tickets: it leaves out "de golpe" ones and those that had something held, and is null with fewer than 5. Covers tickets that came in while at least one kitchen screen of the venue was on. "sePidioEn" is the table this ticket was ordered at, when the check is now at another one (null = it was not moved, or it is not known); "search" finds it by either table. Times are venue-local. Pass venueId.',
    {
      venueId: z.string().describe('Venue (must be in your scope)'),
      from: z
        .string()
        .optional()
        .describe('First day, YYYY-MM-DD (venue business day). Send together with "to"; without both, the last 7 days'),
      to: z.string().optional().describe('Last day, YYYY-MM-DD (venue business day). Send together with "from"; max range 92 days'),
      stationId: z.string().optional().describe('Only this kitchen station (ids come in "estaciones")'),
      search: z.string().optional().describe('Table ("7" or "mesa 7"), customer name or ticket number'),
      page: z.number().int().min(1).optional().describe('Page of the list (default 1)'),
      pageSize: z.number().int().min(1).max(100).optional().describe('Tickets per page (default 50, max 100)'),
    },
    async ({ venueId, from, to, stationId, search, page, pageSize }) => {
      guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('reports:read', venueId) // los mismos candados que la ruta del DASHBOARD: permiso y plan
      if (!(await venueHasFeatureAccess(venueId, 'KITCHEN_DISPLAY'))) {
        const error = await fraseDelCandado('KITCHEN_DISPLAY', venueId, {
          conPlan: plan => `El historial de cocina viene con la pantalla de cocina, en el plan ${plan}.`,
          retirada: 'El historial de cocina ya no se incluye en los planes.',
          escribenos: 'El historial de cocina no viene en tu plan. Escríbenos para agregarlo.',
        })
        return text({ ok: false, planRequired: true, error })
      }
      try {
        // El MCP siempre usa el día de negocio (4:00 a. m. a 3:59:59.999, hz:117e7d39:D6).
        const r = await leerHistorialDeCocina(venueId, { from, to, stationId, q: search, page, pageSize, diaDeNegocio: true })
        if (!r.conPantalla) {
          return text({
            ok: true,
            conPantalla: false,
            mensaje: 'Este negocio todavía no usa la pantalla de cocina, así que no hay historial que contar.',
          })
        }
        const { timezone } = await prisma.venue.findUniqueOrThrow({ where: { id: venueId }, select: { timezone: true } })
        const hora = (d: Date | null) => (d ? formatInTimeZone(d, timezone, 'yyyy-MM-dd HH:mm') : null)
        const { tiempoTipico, ...conteos } = r.resumen
        return text({
          ok: true,
          timezone,
          periodo: { from: hora(r.from), to: hora(r.to) },
          resumen: {
            ...conteos,
            tiempoTipico: tiempoTipico && { duracion: duracion(tiempoTipico.segundos), comandasMedidas: tiempoTipico.de },
          },
          estaciones: r.estaciones,
          comandas: r.rows.map(c => ({
            cuenta: c.cuenta ?? c.folio,
            sePidioEn: c.sePidioEn,
            folio: c.folio,
            tipo: c.tipo,
            estacion: c.estacion,
            entro: hora(c.entro),
            estado: c.estado,
            lista: hora(c.lista),
            duracion: duracion(c.segundos),
            deGolpe: c.deGolpe,
            productos: c.productos.map(p => ({
              nombre: p.nombre,
              cantidad: p.cantidad,
              cancelados: p.cancelados,
              modificadores: p.modificadores,
              notas: p.notas,
              tiempo: p.tiempo,
              empezo: hora(p.empezo),
              lista: hora(p.lista),
              duracion: duracion(p.segundos),
            })),
          })),
          pagination: r.pagination,
        })
      } catch (err) {
        return text({ ok: false, error: (err as Error).message })
      }
    },
  )
}
