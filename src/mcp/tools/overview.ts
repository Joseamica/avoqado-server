import { dondeHoraRealEntre } from '@/services/shared/horaRealDelAparato'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { ShiftStatus, TransactionStatus } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { venueStartOfDay, venueEndOfDay } from '@/utils/datetime'
import { DIA_DE_NEGOCIO_EN_LA_SALIDA, finDelDiaDeNegocio, hoyDeNegocio, inicioDelDiaDeNegocio } from '@/utils/diaDeNegocio'
import type { McpScope } from '../scope'
import { createGuard } from '../guard'
import { text } from '../respond'
import { planGateMessage } from '../planGate'
import { openOrdersWhere } from '@/services/dashboard/openOrders.service'
import { abonosDeEncargos, ajusteDeEncargos, encargosDelPeriodo } from '@/services/dashboard/salesSummaryCobradoPorAdelantado'
import { WHERE_ORDEN_SIN_TARJETAS } from '@/services/giftCards/giftCardMarks'

const num = (d: { toString(): string } | null): number => (d == null ? 0 : Number(d))
const round2 = (n: number): number => Math.round(n * 100) / 100

export function registerOverviewTools(server: McpServer, scope: McpScope) {
  const guard = createGuard(scope)

  server.tool(
    'today_overview',
    'A one-call snapshot of how a venue is doing RIGHT NOW (today, venue timezone): completed sales & tips so far, how many open/unpaid tabs there are and how much they owe, reservations left today (+ the next one), how many products are low on stock, and how many cash shifts are open. The fast answer to "¿cómo va el día? ¿cómo va todo? dame un resumen". Pass venueId.',
    {
      venueId: z.string().describe('Venue to snapshot (must be in your scope)'),
    },
    async ({ venueId }) => {
      const base = guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('analytics:read', venueId) // read gate — mirror the dashboard's advanced-reports permission
      const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true, name: true } })
      const tz = venue?.timezone || 'America/Mexico_City'
      const now = new Date()
      // Las VENTAS van por día de negocio (hz:117e7d39:D6: de las 4:00 a. m. a 3:59:59.999 a. m.; a la 1:30 a. m. todavía es ayer); las
      // RESERVAS siguen en el día de calendario: a la 1:30 a. m. las «de hoy» son las que vienen hoy, no las de anoche.
      const hoy = hoyDeNegocio(tz, now)
      const ventasDesde = inicioDelDiaDeNegocio(hoy, tz)
      const ventasHasta = finDelDiaDeNegocio(hoy, tz)
      const dayStart = venueStartOfDay(tz)
      const dayEnd = venueEndOfDay(tz)

      const restrictions: Record<string, { permission?: string; planRequired?: boolean; message: string }> = {}
      const canRead = async (section: string, permission: string, feature?: string): Promise<boolean> => {
        if (!guard.tienePermiso(permission, venueId)) {
          restrictions[section] = { permission, message: `Tu rol no permite consultar esta sección (${permission}).` }
          return false
        }
        const gate = feature ? await planGateMessage(venueId, feature, 'Esta sección') : null
        if (gate) {
          restrictions[section] = { planRequired: true, message: gate }
          return false
        }
        return true
      }
      const [canOrders, canInventory, canShifts, canReservations] = await Promise.all([
        canRead('openTabs', 'orders:read'),
        canRead('lowStockItems', 'inventory:read', 'INVENTORY_TRACKING'),
        canRead('openShifts', 'shifts:read'),
        canRead('reservationsToday', 'reservations:read', 'RESERVATIONS'),
      ])

      const [sales, encargos, tabs, lowStockItems, openShifts, reservationsToday, nextReservation] = await Promise.all([
        prisma.payment.aggregate({
          // Ventas, no dinero: la venta de tarjetas de regalo se cobra pero no es venta (lo pagado con su saldo sí).
          // D4: por la hora real del cobro (la del aparato si se cobró sin internet), como el Resumen.
          where: dondeHoraRealEntre(
            { ...base, status: TransactionStatus.COMPLETED, order: WHERE_ORDEN_SIN_TARJETAS },
            ventasDesde,
            ventasHasta,
          ),
          _sum: { amount: true, tipAmount: true },
          _count: { _all: true },
        }),
        encargosDelPeriodo([venueId], tz, ventasDesde, ventasHasta),
        canOrders
          ? prisma.order.aggregate({
              where: openOrdersWhere(base.venueId.in), // la misma «cuenta abierta» que `open_orders`
              _sum: { remainingBalance: true },
              _count: { _all: true },
            })
          : null,
        canInventory
          ? prisma.inventory.count({
              where: {
                ...base,
                minimumStock: { gt: 0 },
                currentStock: { lte: prisma.inventory.fields.minimumStock },
                // hz:7dc9092c:D13: un producto que pasó a receta conserva su fila de cuando era por pieza; no es su existencia.
                product: { OR: [{ inventoryMethod: null }, { inventoryMethod: { not: 'RECIPE' } }] },
              },
            })
          : null,
        canShifts ? prisma.shift.count({ where: { ...base, status: { in: [ShiftStatus.OPEN, ShiftStatus.CLOSING] } } }) : null,
        // hz:ea4f509b:D2: sin el folio de antes de un cambio de clase (`changedToReservationId`): la alumna cuenta una vez.
        canReservations
          ? prisma.reservation.count({ where: { ...base, startsAt: { gte: dayStart, lte: dayEnd }, changedToReservationId: null } })
          : null,
        canReservations
          ? prisma.reservation.findFirst({
              where: { ...base, startsAt: { gte: now, lte: dayEnd }, changedToReservationId: null },
              select: { startsAt: true, partySize: true, guestName: true, confirmationCode: true },
              orderBy: [{ startsAt: 'asc' }, { id: 'asc' }],
            })
          : null,
      ])

      // Un encargo es venta el día en que queda pagado; lo que entró antes va aparte.
      const deEncargos = encargos.get(venueId)!
      const ajuste = ajusteDeEncargos(deEncargos)
      return text({
        venue: venue?.name ?? null,
        venueId,
        asOf: now.toISOString(),
        timezone: tz,
        salesToday: {
          gross: round2(num(sales._sum.amount) + ajuste.importe),
          tips: round2(num(sales._sum.tipAmount) + ajuste.propinas),
          payments: sales._count._all + ajuste.cobros,
        },
        ...abonosDeEncargos(deEncargos),
        diaDeNegocio: DIA_DE_NEGOCIO_EN_LA_SALIDA,
        openTabs: tabs ? { count: tabs._count._all, owed: round2(num(tabs._sum.remainingBalance)) } : null,
        reservationsToday: canReservations
          ? {
              count: reservationsToday,
              next: nextReservation
                ? {
                    at: nextReservation.startsAt.toISOString(),
                    partySize: nextReservation.partySize,
                    guest: nextReservation.guestName,
                    code: nextReservation.confirmationCode,
                  }
                : null,
            }
          : null,
        lowStockItems,
        restrictions,
        openShifts,
      })
    },
  )
}
