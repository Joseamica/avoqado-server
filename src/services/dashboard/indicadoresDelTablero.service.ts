/**
 * Las tarjetas de «Gráficas (Home)» que antes salían siempre en 0 (tablero hz:117e7d39:D1): el DASHBOARD las leía de
 * `basic-metrics`, que nunca las mandó. Aquí salen del periodo, sumadas en Postgres.
 *
 * - Órdenes = cuentas que son VENTA con la regla entera del Resumen de ventas (`sqlCuentaQueEsVenta`) y que recibieron en el
 *   periodo un cobro que la tarjeta «Transacciones» de la misma pantalla también cuenta (las reglas de `basic-metrics`:
 *   completado, no devolución, por su hora real, sin crédito de cambio). Un abono a una mesa que todavía debe no es orden (es
 *   «Sin cobrar»); el reparto que el negocio no ha aceptado tampoco. Precedente del 18-oct: «órdenes» = cuentas COBRADAS. Los
 *   cobros del QR anterior no traen cuenta: suman transacciones y no órdenes. Al revés, una cuenta pagada sólo con «Pagado en
 *   línea» (el anticipo de una reserva, hz:fa9494ad:D14) es venta y cuenta como orden, pero no suma transacción: ese cobro no
 *   es dinero nuevo y «Transacciones» no lo cuenta. Un encargo es orden el día en que queda pagado completo, no el de sus abonos.
 * - Artículos: los renglones que siguen en la cuenta (un renglón retirado se conserva para auditoría y no cuenta).
 * - Comensales: sólo cuentas de MESA de verdad (sin las fichas de barra, «Sin mesa»). La venta de mostrador («Cobrar») guarda 1
 *   sin preguntar (Codex r1 #6, r2 #5).
 * - Reservas: las de la pantalla Reservaciones, y sólo con su permiso `reservations:read` (Codex r2 #3): sin él, `null` y el
 *   panel lo dice.
 * - Sin horas trabajadas: «Ventas por hora laboral» salió del tablero (founder, 2-dic, «A») hasta hacerla con día de negocio y
 *   las horas de Asistencia, como Toast.
 * - Lo que no tiene dato sale `null` (el panel pinta «—»), nunca 0.
 */
import { Prisma } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import { sqlPaymentIsNotExchangeCredit } from '../exchanges/exchangeMarks'
import { sqlRangoHoraRealSql } from '../shared/horaRealDelAparato'
import { getReservationStats } from './reservation.dashboard.service'
import { sqlCuentaQueEsVenta } from './salesSummaryPoblacion'

export interface IndicadoresDelTablero {
  orderStats: {
    totalOrders: number
    avgItemsPerOrder: number | null
    uniqueCustomers: number
    avgCovers: number | null
  }
  /** `null` = quien pregunta no tiene `reservations:read`. */
  reservationStats: { total: number; noShowRate: number | null; cancellationRate: number | null } | null
}

const redondear = (n: number, decimales: number) => Number(n.toFixed(decimales))
const num = (v: unknown) => Number(v ?? 0)

export async function getIndicadoresDelTablero(
  venueId: string,
  fromDate: Date,
  toDate: Date,
  { conReservas }: { conReservas: boolean },
): Promise<IndicadoresDelTablero> {
  const [[cuentas], reservas] = await Promise.all([
    prisma.$queryRaw<Array<{ ordenes: unknown; piezas: unknown; clientes: unknown; conComensales: unknown; comensales: unknown }>>`
      WITH pagadas AS (
        SELECT p."orderId" AS id
        FROM "Payment" p
        JOIN "Order" o ON o."id" = p."orderId" AND o."workOrderId" IS NULL
        WHERE p."venueId" = ${venueId}
          AND p."status" = 'COMPLETED'
          AND p."type" <> 'REFUND'
          AND ${sqlRangoHoraRealSql('p', fromDate, toDate)}
          AND ${sqlPaymentIsNotExchangeCredit('p')}
        UNION
        -- Un encargo es orden el día en que quedó pagado completo, haya cobro ese día o no.
        SELECT o."id"
        FROM "Order" o
        WHERE o."venueId" = ${venueId} AND o."workOrderId" IS NOT NULL AND ${sqlRangoHoraRealSql('o', fromDate, toDate)}
      ),
      cuentas AS (
        -- Las cuentas que son VENTA con la regla entera del Resumen (\`sqlCuentaQueEsVenta\`, la misma del correo nocturno y de los
        -- canales): ni canceladas ni borradas, ni el reparto que el negocio no ha aceptado, ni las abiertas que todavía deben, ni las
        -- de tarjetas de regalo (Codex r1 #4, r2 #4, r3 #5). El LATERAL con OFFSET 0 la calcula una vez por cuenta.
        SELECT o."id" AS id
        FROM "Order" o
        JOIN pagadas pg ON pg.id = o."id"
        CROSS JOIN LATERAL (SELECT ${Prisma.raw(sqlCuentaQueEsVenta('o'))} AS es OFFSET 0) venta
        WHERE o."venueId" = ${venueId} AND venta.es
      )
      SELECT
        (SELECT COUNT(*) FROM cuentas) AS "ordenes",
        (SELECT COALESCE(SUM(oi."quantity"), 0) FROM "OrderItem" oi JOIN cuentas c ON c.id = oi."orderId" WHERE oi."removedAt" IS NULL) AS "piezas",
        (SELECT COUNT(DISTINCT x.cliente) FROM (
           SELECT o."customerId" AS cliente FROM "Order" o JOIN cuentas c ON c.id = o."id" WHERE o."customerId" IS NOT NULL
           UNION ALL
           SELECT oc."customerId" FROM "OrderCustomer" oc JOIN cuentas c ON c.id = oc."orderId"
         ) x) AS "clientes",
        (SELECT COUNT(*) FROM "Order" o JOIN cuentas c ON c.id = o."id"
           JOIN "Table" t ON t."id" = o."tableId" AND t."isTabSlot" = false WHERE o."covers" > 0) AS "conComensales",
        (SELECT COALESCE(SUM(o."covers"), 0) FROM "Order" o JOIN cuentas c ON c.id = o."id"
           JOIN "Table" t ON t."id" = o."tableId" AND t."isTabSlot" = false WHERE o."covers" > 0) AS "comensales"
    `,
    conReservas ? getReservationStats(venueId, fromDate, toDate) : Promise.resolve(null),
  ])

  const ordenes = num(cuentas?.ordenes)
  const conComensales = num(cuentas?.conComensales)
  // El MISMO redondeo que Reservaciones (`getReservationStats`): con toFixed, 51 de 2,000 daba 2.5 % aquí y 2.6 % allá (Codex r5 #2).
  const porcentaje = (r: NonNullable<typeof reservas>, estado: string) =>
    r.total > 0 ? Math.round(((r.byStatus[estado] ?? 0) / r.total) * 100 * 10) / 10 : null

  return {
    orderStats: {
      totalOrders: ordenes,
      avgItemsPerOrder: ordenes > 0 ? redondear(num(cuentas?.piezas) / ordenes, 1) : null,
      uniqueCustomers: num(cuentas?.clientes),
      avgCovers: conComensales > 0 ? redondear(num(cuentas?.comensales) / conComensales, 1) : null,
    },
    reservationStats: reservas
      ? {
          total: reservas.total,
          noShowRate: reservas.total > 0 ? reservas.noShowRate : null,
          cancellationRate: porcentaje(reservas, 'CANCELLED'),
        }
      : null,
  }
}
