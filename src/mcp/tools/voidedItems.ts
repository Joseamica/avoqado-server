import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { ActionType } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { DEFAULT_TIMEZONE, formatInVenueTimezone, parseDbDateRange, zonaValida } from '@/utils/datetime'
import { diaDeNegocioDe, HORA_DE_CORTE } from '@/utils/diaDeNegocio'
import type { McpScope } from '../scope'
import { createGuard } from '../guard'
import { text } from '../respond'
import { orderReadableVenuesFor } from './orders'

const POR_PAGINA = 25
const MAX_ANULACIONES_POR_CUENTA = 20
/** Al pedir UNA cuenta por su número (`numero`) caben más anulaciones: es como se sigue una cuenta con `masAnulaciones`. */
const MAX_ANULACIONES_CUENTA_PEDIDA = 100
/** 400 páginas × 25 = 10,000 cuentas: más allá se acota el periodo o se pide la cuenta por su número (el `skip` no se dispara). */
const MAX_PAGINA = 400
const DIA = /^\d{4}-\d{2}-\d{2}$/

/** «¿Qué productos se anularon ayer?»: las cuentas con al menos un producto anulado, con qué, por qué y quién. */
export function registerVoidedItemsTools(server: McpServer, scope: McpScope) {
  const orderReadableVenues = orderReadableVenuesFor(createGuard(scope), scope)

  server.tool(
    'voided_items',
    'Voided items (products taken off an order after being added): orders OPENED in the date range (default last 7 days) that have at least one voided item. Cancelled orders are not included, and voids made today on an order opened earlier fall in that earlier day. For each order: number, status, opening time and every void with the item names, the reason, who did it and when (up to 20 voids per order; masAnulaciones says how many more there are). 25 orders per page (up to page 400), newest first: cuentas is the total, ask for page 2, 3… to see the rest. To see more voids of an order that shows masAnulaciones, pass its number as numero: it returns the orders with that number (there can be more than one, so each order carries its id), with up to 100 voids each; without fromDate/toDate it is not limited to the last 7 days; pass venueId too. Answers "¿qué productos se anularon ayer? ¿quién los anuló y por qué?". Pass venueId to focus one venue; optionally fromDate/toDate (YYYY-MM-DD), page and numero.',
    {
      venueId: z.string().optional().describe('Focus one venue (must be in your scope); omit for all your venues'),
      fromDate: z.string().regex(DIA, 'Usa el formato YYYY-MM-DD').optional().describe('Start date YYYY-MM-DD (default: 7 days ago)'),
      toDate: z.string().regex(DIA, 'Usa el formato YYYY-MM-DD').optional().describe('End date YYYY-MM-DD (default: today)'),
      page: z.number().int().min(1).max(MAX_PAGINA).default(1).describe(`Page number, 25 orders per page, up to ${MAX_PAGINA} (default 1)`),
      numero: z
        .string()
        .trim()
        .min(1)
        .max(100)
        .optional()
        .describe(
          'Order number (e.g. from a previous answer): returns the orders with that number (there can be more than one) with up to 100 voids each; not limited to the last 7 days unless fromDate/toDate are given',
        ),
    },
    async ({ venueId, fromDate, toDate, page = 1, numero }) => {
      const venueIds = orderReadableVenues(venueId) // scope + orders:read gate
      // Día de NEGOCIO (4:00 a. m. a 3:59:59.999, hz:117e7d39:D6) en la zona de CADA sucursal (hallazgo #4): se lee la zona de las
      // sucursales y se arma un rango por zona. Una sola sucursal o varias de la misma zona comparten un rango.
      const zonas = new Map<string, string>() // sucursal → su zona
      if (venueIds.length === 1) {
        const venue = await prisma.venue.findUnique({ where: { id: venueIds[0] }, select: { timezone: true } })
        zonas.set(venueIds[0], zonaValida(venue?.timezone))
      } else if (venueIds.length > 1) {
        const venues = await prisma.venue.findMany({
          where: { id: { in: venueIds } },
          select: { id: true, timezone: true },
          take: venueIds.length,
        })
        for (const v of venues) zonas.set(v.id, zonaValida(v.timezone))
      }
      const zonaDe = (id: string | undefined) => (id && zonas.get(id)) || DEFAULT_TIMEZONE
      const porZona = new Map<string, string[]>() // zona → sus sucursales
      for (const id of venueIds) porZona.set(zonaDe(id), [...(porZona.get(zonaDe(id)) ?? []), id])
      if (porZona.size === 0) porZona.set(DEFAULT_TIMEZONE, []) // sin sucursales también se valida la fecha (400)
      const rangos = [...porZona].map(([zona, ids]) => ({ zona, ids, ...parseDbDateRange(fromDate, toDate, zona, 7, HORA_DE_CORTE) }))
      // La zona con la que se presenta el periodo: la de todas si es una sola. Con zonas distintas, ninguna (null): cada hora ya sale en
      // la zona de SU sucursal y una sola zona mentiría.
      const tz = rangos.length === 1 ? rangos[0].zona : null
      const { from, to } = rangos[0]
      // Una cuenta pedida por su número no se recorta a «los últimos 7 días» si nadie pidió fechas (si no, una cuenta vieja «no existe»).
      const sinPeriodo = !!numero && !fromDate && !toDate
      const periodo = sinPeriodo ? null : { desde: diaDeNegocioDe(from, rangos[0].zona), hasta: diaDeNegocioDe(to, rangos[0].zona) }
      const vacio = { cuentas: 0, pagina: page, porPagina: POR_PAGINA, ordenes: [], periodo, zonaHoraria: tz }
      if (venueIds.length === 0) return text(vacio)

      // El MISMO where que el listado del DASHBOARD («Con productos anulados»); sólo cambia el alcance de sucursales.
      const { buildOrdersWhereClause } = await import('@/services/dashboard/order.dashboard.service')
      // Un rango por zona: con una sola, el `createdAt` directo; con varias, un OR de (sucursales de la zona + su rango).
      const delPeriodo = sinPeriodo
        ? {}
        : rangos.length === 1
          ? { createdAt: { gte: from, lte: to } }
          : { OR: rangos.map(r => ({ venueId: { in: r.ids }, createdAt: { gte: r.from, lte: r.to } })) }
      const where = {
        ...buildOrdersWhereClause(venueIds[0], { withVoids: true }),
        ...delPeriodo,
        venueId: { in: venueIds },
        // `Order.orderNumber` no tiene índice único (los folios de integraciones se guardan tal cual): puede dar más de una cuenta, acotada por `take`.
        ...(numero ? { orderNumber: numero } : {}),
      }
      const anulacionesPorCuenta = numero ? MAX_ANULACIONES_CUENTA_PEDIDA : MAX_ANULACIONES_POR_CUENTA
      const [cuentas, ordenes] = await Promise.all([
        prisma.order.count({ where }),
        prisma.order.findMany({
          where,
          select: {
            id: true,
            venueId: true,
            orderNumber: true,
            status: true,
            createdAt: true,
            venue: { select: { name: true } },
            // En la misma consulta (sin N+1) y acotadas por cuenta; el `groupBy` de abajo dice cuántas faltan.
            actions: {
              where: { actionType: ActionType.VOID },
              orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
              take: anulacionesPorCuenta,
              select: { reason: true, metadata: true, createdAt: true, performedBy: { select: { firstName: true, lastName: true } } },
            },
          },
          // El id va al final y a la vista: sin él, una cuenta se pierde o se repite entre páginas.
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          skip: (page - 1) * POR_PAGINA,
          take: POR_PAGINA,
        }),
      ])
      // Total de anulaciones de las cuentas de ESTA página, en una sola consulta agrupada (no el `_count` relacional, que corre por fila).
      const totales = new Map<string, number>()
      if (ordenes.length > 0) {
        const grupos = await prisma.orderAction.groupBy({
          by: ['orderId'],
          where: { orderId: { in: ordenes.map(o => o.id) }, actionType: ActionType.VOID },
          _count: true,
        })
        for (const g of grupos) totales.set(g.orderId, g._count)
      }
      const hora = (fecha: Date, zona: string) => formatInVenueTimezone(fecha, zona, 'yyyy-MM-dd HH:mm')

      return text({
        ...vacio,
        cuentas,
        ordenes: ordenes.map(o => {
          const faltan = (totales.get(o.id) ?? 0) - o.actions.length
          return {
            id: o.id,
            numero: o.orderNumber,
            estado: o.status,
            sucursal: o.venue?.name ?? null,
            hora: hora(o.createdAt, zonaDe(o.venueId)), // la hora de la zona de SU sucursal
            anulaciones: o.actions.map(a => {
              // `itemNames` falta en las anulaciones viejas: ahí va [] (no se inventa el producto).
              const nombres = (a.metadata as { itemNames?: unknown } | null)?.itemNames
              const quien = a.performedBy ? `${a.performedBy.firstName ?? ''} ${a.performedBy.lastName ?? ''}`.trim() : ''
              return {
                productos: Array.isArray(nombres) ? nombres.filter((n): n is string => typeof n === 'string' && n.trim() !== '') : [],
                motivo: a.reason ?? null,
                quien: quien || null,
                hora: hora(a.createdAt, zonaDe(o.venueId)),
              }
            }),
            ...(faltan > 0 ? { masAnulaciones: faltan } : {}),
          }
        }),
      })
    },
  )
}
