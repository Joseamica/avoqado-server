/**
 * Las tarjetas de «Gráficas (Home)» que antes salían siempre en 0 (tablero hz:117e7d39:D1): el DASHBOARD las leía de
 * `basic-metrics`, que nunca las mandó. Aquí salen del periodo, sumadas en Postgres.
 *
 * - Órdenes = cuentas con al menos un cobro del periodo, con las reglas de los cobros del Inicio (`basic-metrics`): cobro
 *   completado, no devolución, por su hora real, cuenta no cancelada, sin tarjetas de regalo ni crédito de cambio. Es lo que el
 *   mercado llama «órdenes» (cuentas COBRADAS; precedente del 18-oct). A diferencia de `basic-metrics`, un cobro con tipo
 *   vacío cuenta como venta, como en el Resumen de ventas (D10.1).
 * - Lo que no tiene dato sale `null` (el panel pinta «—»), nunca 0: sin órdenes no hay promedio de artículos, sin comensales
 *   capturados no hay promedio de comensales, sin checadas no hay horas, sin reservas no hay porcentajes.
 */
import prisma from '../../utils/prismaClient'
import { utcTs } from '../../utils/sqlDates'
import { sqlPaymentIsNotExchangeCredit } from '../exchanges/exchangeMarks'
import { sqlOrdenSinTarjetas } from '../giftCards/giftCardMarks'
import { sqlRangoHoraRealSql } from '../shared/horaRealDelAparato'
import { getReservationStats } from './reservation.dashboard.service'

export interface IndicadoresDelTablero {
  orderStats: {
    totalOrders: number
    avgItemsPerOrder: number | null
    uniqueCustomers: number
    avgCovers: number | null
  }
  laborStats: { totalLaborHours: number | null; timeEntries: number }
  reservationStats: { total: number; noShowRate: number | null; cancellationRate: number | null }
}

const redondear = (n: number, decimales: number) => Number(n.toFixed(decimales))
const num = (v: unknown) => Number(v ?? 0)

export async function getIndicadoresDelTablero(
  venueId: string,
  fromDate: Date,
  toDate: Date,
  ahora: Date = new Date(),
): Promise<IndicadoresDelTablero> {
  // Una checada abierta cuenta hasta ahora, o hasta el fin del periodo si el periodo ya pasó.
  const corte = ahora < toDate ? ahora : toDate

  const [[cuentas], [checadas], reservas] = await Promise.all([
    prisma.$queryRaw<Array<{ ordenes: unknown; piezas: unknown; clientes: unknown; conComensales: unknown; comensales: unknown }>>`
      WITH cuentas AS (
        SELECT DISTINCT p."orderId" AS id
        FROM "Payment" p
        JOIN "Order" o ON o."id" = p."orderId"
        WHERE p."venueId" = ${venueId}
          AND o."venueId" = ${venueId}
          AND p."status" = 'COMPLETED'
          AND p."type" IS DISTINCT FROM 'REFUND'
          AND ${sqlRangoHoraRealSql('p', fromDate, toDate)}
          AND o."status" <> 'CANCELLED'
          AND ${sqlOrdenSinTarjetas('p."orderId"')}
          AND ${sqlPaymentIsNotExchangeCredit('p')}
      )
      SELECT
        (SELECT COUNT(*) FROM cuentas) AS "ordenes",
        (SELECT COALESCE(SUM(oi."quantity"), 0) FROM "OrderItem" oi JOIN cuentas c ON c.id = oi."orderId") AS "piezas",
        (SELECT COUNT(DISTINCT x.cliente) FROM (
           SELECT o."customerId" AS cliente FROM "Order" o JOIN cuentas c ON c.id = o."id" WHERE o."customerId" IS NOT NULL
           UNION ALL
           SELECT oc."customerId" FROM "OrderCustomer" oc JOIN cuentas c ON c.id = oc."orderId"
         ) x) AS "clientes",
        (SELECT COUNT(*) FROM "Order" o JOIN cuentas c ON c.id = o."id" WHERE o."covers" > 0) AS "conComensales",
        (SELECT COALESCE(SUM(o."covers"), 0) FROM "Order" o JOIN cuentas c ON c.id = o."id" WHERE o."covers" > 0) AS "comensales"
    `,
    prisma.$queryRaw<Array<{ checadas: unknown; horas: unknown }>>`
      SELECT
        COUNT(*) AS "checadas",
        COALESCE(SUM(
          CASE
            WHEN t."clockOutTime" IS NOT NULL THEN COALESCE(
              t."totalHours",
              GREATEST(0, EXTRACT(EPOCH FROM (t."clockOutTime" - t."clockInTime")) / 3600.0 - COALESCE(t."breakMinutes", 0) / 60.0)
            )
            ELSE GREATEST(0, EXTRACT(EPOCH FROM (${utcTs(corte)} - t."clockInTime")) / 3600.0 - COALESCE(t."breakMinutes", 0) / 60.0)
          END
        ), 0) AS "horas"
      FROM "time_entries" t
      WHERE t."venueId" = ${venueId}
        AND t."clockInTime" >= ${utcTs(fromDate)} AND t."clockInTime" <= ${utcTs(toDate)}
    `,
    getReservationStats(venueId, fromDate, toDate),
  ])

  const ordenes = num(cuentas?.ordenes)
  const conComensales = num(cuentas?.conComensales)
  const totalChecadas = num(checadas?.checadas)
  const totalReservas = reservas.total
  const porcentaje = (estado: string) => (totalReservas > 0 ? redondear(((reservas.byStatus[estado] ?? 0) / totalReservas) * 100, 1) : null)

  return {
    orderStats: {
      totalOrders: ordenes,
      avgItemsPerOrder: ordenes > 0 ? redondear(num(cuentas?.piezas) / ordenes, 1) : null,
      uniqueCustomers: num(cuentas?.clientes),
      avgCovers: conComensales > 0 ? redondear(num(cuentas?.comensales) / conComensales, 1) : null,
    },
    laborStats: { totalLaborHours: totalChecadas > 0 ? redondear(num(checadas?.horas), 2) : null, timeEntries: totalChecadas },
    reservationStats: { total: totalReservas, noShowRate: porcentaje('NO_SHOW'), cancellationRate: porcentaje('CANCELLED') },
  }
}
