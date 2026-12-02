/**
 * Las tarjetas de «Gráficas (Home)» que antes salían siempre en 0 (tablero hz:117e7d39:D1): el DASHBOARD las leía de
 * `basic-metrics`, que nunca las mandó. Aquí salen del periodo, sumadas en Postgres.
 *
 * - Órdenes = cuentas COBRADAS (la misma regla del Resumen de ventas, `sqlCuentaCobrada`) que recibieron en el periodo un cobro
 *   que la tarjeta «Transacciones» de la misma pantalla también cuenta (las reglas de `basic-metrics`: completado, no
 *   devolución, por su hora real, sin tarjetas de regalo ni crédito de cambio). Un abono a una mesa que todavía debe no es
 *   orden (es «Sin cobrar»). Precedente del 18-oct: «órdenes» = cuentas COBRADAS. Los cobros del QR anterior no traen cuenta:
 *   suman transacciones y no órdenes.
 * - Artículos: los renglones que siguen en la cuenta (un renglón retirado se conserva para auditoría y no cuenta).
 * - Comensales: sólo cuentas de MESA. La venta de mostrador («Cobrar») guarda 1 sin preguntar (Codex r1 #6).
 * - Horas: checadas del periodo que no se rechazaron, como Asistencia; la abierta cuenta hasta ahora (o hasta el fin del
 *   periodo) y se le restan sus descansos, también el que sigue abierto. Sólo con `attendance:read` (Codex r1 #1): sin el
 *   permiso, `laborStats` sale `null` y el panel lo dice.
 * - Lo que no tiene dato sale `null` (el panel pinta «—»), nunca 0.
 */
import { Prisma } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import { utcTs } from '../../utils/sqlDates'
import { sqlPaymentIsNotExchangeCredit } from '../exchanges/exchangeMarks'
import { sqlOrdenSinTarjetas } from '../giftCards/giftCardMarks'
import { sqlRangoHoraRealSql } from '../shared/horaRealDelAparato'
import { getReservationStats } from './reservation.dashboard.service'
import { sqlCuentaCobrada } from './salesSummaryPoblacion'

export interface IndicadoresDelTablero {
  orderStats: {
    totalOrders: number
    avgItemsPerOrder: number | null
    uniqueCustomers: number
    avgCovers: number | null
  }
  /** `null` = quien pregunta no tiene `attendance:read`. */
  laborStats: { totalLaborHours: number | null; timeEntries: number } | null
  reservationStats: { total: number; noShowRate: number | null; cancellationRate: number | null }
}

const redondear = (n: number, decimales: number) => Number(n.toFixed(decimales))
const num = (v: unknown) => Number(v ?? 0)

export async function getIndicadoresDelTablero(
  venueId: string,
  fromDate: Date,
  toDate: Date,
  { conHoras, ahora = new Date() }: { conHoras: boolean; ahora?: Date },
): Promise<IndicadoresDelTablero> {
  // Una checada abierta cuenta hasta ahora, o hasta el fin del periodo si el periodo ya pasó.
  const corte = utcTs(ahora < toDate ? ahora : toDate)

  const [[cuentas], checadas, reservas] = await Promise.all([
    prisma.$queryRaw<Array<{ ordenes: unknown; piezas: unknown; clientes: unknown; conComensales: unknown; comensales: unknown }>>`
      WITH cuentas AS (
        SELECT DISTINCT p."orderId" AS id
        FROM "Payment" p
        JOIN "Order" o ON o."id" = p."orderId"
        WHERE p."venueId" = ${venueId}
          AND o."venueId" = ${venueId}
          AND p."status" = 'COMPLETED'
          AND p."type" <> 'REFUND'
          AND ${sqlRangoHoraRealSql('p', fromDate, toDate)}
          AND o."status" <> 'CANCELLED'
          AND ${sqlOrdenSinTarjetas('p."orderId"')}
          AND ${sqlPaymentIsNotExchangeCredit('p')}
          AND ${Prisma.raw(sqlCuentaCobrada('o'))}
      )
      SELECT
        (SELECT COUNT(*) FROM cuentas) AS "ordenes",
        (SELECT COALESCE(SUM(oi."quantity"), 0) FROM "OrderItem" oi JOIN cuentas c ON c.id = oi."orderId" WHERE oi."removedAt" IS NULL) AS "piezas",
        (SELECT COUNT(DISTINCT x.cliente) FROM (
           SELECT o."customerId" AS cliente FROM "Order" o JOIN cuentas c ON c.id = o."id" WHERE o."customerId" IS NOT NULL
           UNION ALL
           SELECT oc."customerId" FROM "OrderCustomer" oc JOIN cuentas c ON c.id = oc."orderId"
         ) x) AS "clientes",
        (SELECT COUNT(*) FROM "Order" o JOIN cuentas c ON c.id = o."id" WHERE o."tableId" IS NOT NULL AND o."covers" > 0) AS "conComensales",
        (SELECT COALESCE(SUM(o."covers"), 0) FROM "Order" o JOIN cuentas c ON c.id = o."id" WHERE o."tableId" IS NOT NULL AND o."covers" > 0) AS "comensales"
    `,
    conHoras
      ? prisma.$queryRaw<Array<{ checadas: unknown; horas: unknown }>>`
          SELECT
            COUNT(*) AS "checadas",
            COALESCE(SUM(
              CASE
                WHEN t."clockOutTime" IS NOT NULL AND t."totalHours" IS NOT NULL THEN t."totalHours"
                ELSE GREATEST(0,
                  EXTRACT(EPOCH FROM (COALESCE(t."clockOutTime", ${corte}) - t."clockInTime")) / 3600.0
                  - COALESCE(
                      (SELECT SUM(EXTRACT(EPOCH FROM (LEAST(COALESCE(b."endTime", ${corte}), COALESCE(t."clockOutTime", ${corte})) - b."startTime")))
                       FROM "time_entry_breaks" b
                       WHERE b."timeEntryId" = t."id" AND b."startTime" < COALESCE(t."clockOutTime", ${corte})),
                      COALESCE(t."breakMinutes", 0) * 60.0
                    ) / 3600.0
                )
              END
            ), 0) AS "horas"
          FROM "time_entries" t
          WHERE t."venueId" = ${venueId}
            AND t."clockInTime" >= ${utcTs(fromDate)} AND t."clockInTime" <= ${utcTs(toDate)}
            AND t."validationStatus" IS DISTINCT FROM 'REJECTED'
        `
      : Promise.resolve(null),
    getReservationStats(venueId, fromDate, toDate),
  ])

  const ordenes = num(cuentas?.ordenes)
  const conComensales = num(cuentas?.conComensales)
  const totalReservas = reservas.total
  const porcentaje = (estado: string) => (totalReservas > 0 ? redondear(((reservas.byStatus[estado] ?? 0) / totalReservas) * 100, 1) : null)

  let laborStats: IndicadoresDelTablero['laborStats'] = null
  if (checadas) {
    const totalChecadas = num(checadas[0]?.checadas)
    // Cuatro decimales: el panel divide entre las horas, y un redondeo a centésimas infla las ventas por hora de un rato corto.
    laborStats = { totalLaborHours: totalChecadas > 0 ? redondear(num(checadas[0]?.horas), 4) : null, timeEntries: totalChecadas }
  }

  return {
    orderStats: {
      totalOrders: ordenes,
      avgItemsPerOrder: ordenes > 0 ? redondear(num(cuentas?.piezas) / ordenes, 1) : null,
      uniqueCustomers: num(cuentas?.clientes),
      avgCovers: conComensales > 0 ? redondear(num(cuentas?.comensales) / conComensales, 1) : null,
    },
    laborStats,
    reservationStats: { total: totalReservas, noShowRate: porcentaje('NO_SHOW'), cancellationRate: porcentaje('CANCELLED') },
  }
}
