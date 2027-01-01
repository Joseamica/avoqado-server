/**
 * Ventas de VARIAS sucursales en una lectura, por hora, día o mes: los mismos números, al centavo, que hoy enseñan una por una el Inicio
 * y el Resumen de ventas. Los tres enunciados son copia de los suyos (cada uno dice de cuál); lo que los mantiene iguales es
 * `tests/integration/negocios/ventasPorSucursal.integration.test.ts`, que compara contra esas funciones.
 *
 * Sólo lee. El puente del QR anterior (vive en otra base) no está aquí: lo suma quien llama.
 */
import { Prisma } from '@prisma/client'
import { foldGiveawaysIntoSummary } from '@/services/dashboard/salesGiveaways'
import { encargosPorCubeta } from '@/services/dashboard/salesSummaryCobradoPorAdelantado'
import { sqlAdelantado, sqlCargosDeLaCuenta, sqlLateralDeLaCuenta, sqlNoEsAjusteDeLaApp } from '@/services/dashboard/salesSummaryPoblacion'
import { sqlPaymentIsNotExchangeCredit } from '@/services/exchanges/exchangeMarks'
import { sqlDevueltoDeLoCobradoDeMas } from '@/services/dashboard/devueltoDeLoCobradoDeMas'
import { sqlOrdenSinTarjetasTexto } from '@/services/giftCards/giftCardMarks'
import { sqlPaymentIsNotReservationPrepayment } from '@/services/reservation/reservationPrepaymentMarks'
import { MARGEN_DE_LECTURA_ANTES_MS, MARGEN_DE_LECTURA_MS, sqlHoraReal, sqlRangoHoraReal } from '@/services/shared/horaRealDelAparato'
import { sqlImpuestoQueSeCobraAparte } from '@/services/shared/orderBalance'
import { diaDeNegocioSqlRaw } from '@/utils/diaDeNegocioSql'
import prisma from '@/utils/prismaClient'
import { zonaDelCalculo } from '@/utils/sanitizeTimezone'
import { localWallClockRaw, utcTsParam } from '@/utils/sqlDates'

export type Cubeta = 'hour' | 'day' | 'month'

/** Importes en pesos con dos decimales. */
export interface FilaDeVentas {
  venueId: string
  /** 'HH' (hora local), 'YYYY-MM-DD' (día de negocio) o 'YYYY-MM' */
  cubeta: string
  grossSales: number
  discounts: number
  refunds: number
  netSales: number
  /** «Sin cobrar»: lo que deben las cuentas abiertas, sin propina. */
  unpaid: number
  transactions: number
  /** Ventas: una pagada en varios cobros cuenta una vez, en la cubeta del primero; un encargo, en la del día en que quedó pagado. */
  salesCount: number
  /** Lo cobrado, sin propina. */
  charged: number
  /** Lo de `salesCount`: lo cobrado, y de un encargo toda su venta el día en que quedó pagado, no sus abonos. */
  salesAmount: number
}

type Totales = Omit<FilaDeVentas, 'venueId' | 'cubeta'>
type Suma = Prisma.Decimal | null
type Llave = { venueId: string; cubeta: string }

const EN_CERO: Totales = {
  grossSales: 0,
  discounts: 0,
  refunds: 0,
  netSales: 0,
  unpaid: 0,
  transactions: 0,
  salesCount: 0,
  charged: 0,
  salesAmount: 0,
}
const IMPORTES = ['grossSales', 'discounts', 'refunds', 'netSales', 'unpaid', 'charged', 'salesAmount'] as const

const centavos = (pesos: Suma | number): number => Math.round(Number(pesos ?? 0) * 100)

/** El día y el mes son los de negocio (de 4:00 a 4:00); la hora es la del reloj. */
function sqlCubeta(cubeta: Cubeta, zona: string, alias: string): string {
  const hora = sqlHoraReal(alias)
  if (cubeta === 'hour') return `to_char(${localWallClockRaw(zona, hora)}, 'HH24')`
  return `to_char(${diaDeNegocioSqlRaw(zona, hora)}, '${cubeta === 'day' ? 'YYYY-MM-DD' : 'YYYY-MM'}')`
}

/**
 * `zona` es la de todas las sucursales de la lectura; `desde` y `hasta` van incluidos. Una cubeta sin movimientos no trae fila. Sin orden:
 * lo pone quien llama.
 */
export async function ventasPorSucursal(
  venueIds: string[],
  zona: string,
  desde: Date,
  hasta: Date,
  cubeta: Cubeta,
): Promise<FilaDeVentas[]> {
  if (venueIds.length === 0) return []
  const tz = zonaDelCalculo(zona)
  const rango = (alias: string) => sqlRangoHoraReal(alias, utcTsParam(2), utcTsParam(3))

  const [cuentas, reembolsos, cobros, encargos] = await Promise.all([
    // Copia del enunciado 1 de `getSalesSummary` (`grossSalesResult`); los compara `ventasPorSucursal.integration.test.ts`.
    prisma.$queryRawUnsafe<Array<Llave & { ventas: Suma; descuentos: Suma; promos_centavos: Suma; cortesias: Suma; sin_cobrar: Suma }>>(
      `
      SELECT o."venueId", ${sqlCubeta(cubeta, tz, 'o')} AS cubeta,
             SUM(o.subtotal + ${sqlImpuestoQueSeCobraAparte('o')} + ${sqlCargosDeLaCuenta('o')}) FILTER (WHERE cuenta.es_venta) AS ventas,
             SUM(LEAST(o."discountAmount", o.subtotal)) FILTER (WHERE cuenta.es_venta) AS descuentos,
             SUM(promo.centavos) FILTER (WHERE cuenta.es_venta) AS promos_centavos,
             SUM(comp.regalado) FILTER (WHERE cuenta.es_venta) AS cortesias,
             SUM(cuenta.falta) FILTER (WHERE cuenta.abierta AND NOT cuenta.es_venta) AS sin_cobrar
      FROM "Order" o
      ${sqlLateralDeLaCuenta('o')}
      LEFT JOIN LATERAL (SELECT SUM("discountCents") AS centavos FROM "OrderPromotion" WHERE "orderId" = o.id) promo ON TRUE
      LEFT JOIN LATERAL (
        SELECT SUM("discountAmount") AS regalado FROM "OrderItem" WHERE "orderId" = o.id AND "isCortesia" = TRUE AND total = 0
      ) comp ON TRUE
      WHERE o."venueId" = ANY($1::text[])
        AND ${rango('o')}
        AND o.status NOT IN ('CANCELLED', 'DELETED')
        AND ${sqlOrdenSinTarjetasTexto('o.id')}
      GROUP BY 1, 2
    `,
      venueIds,
      desde,
      hasta,
    ),
    // Copia de `refundsResult` de `getSalesSummary` (vista de ventas: sólo lo que de verdad salió, sin la propina devuelta); los compara
    // `ventasPorSucursal.integration.test.ts`. Lo que volvió a deberse se resta en cada fila, como en su «Por periodo», para que las
    // barras sumen el total. Una excepción: un REFUND guardado en positivo aquí suma como los demás, y en la cabecera del Resumen, que
    // suma con signo, les resta. Medido en producción (26-dic-2026): 0 de 79.
    prisma.$queryRawUnsafe<Array<Llave & { reembolsos: Suma }>>(
      `
      SELECT p."venueId", ${sqlCubeta(cubeta, tz, 'p')} AS cubeta,
             SUM(ABS(p.amount) - COALESCE(p."reopenedAmount", 0) - ${sqlDevueltoDeLoCobradoDeMas('p')}) AS reembolsos
      FROM "Payment" p
      JOIN "Order" o ON o.id = p."orderId"
      WHERE p."venueId" = ANY($1::text[])
        AND ${rango('p')}
        AND p.type = 'REFUND'
        AND p.status = 'COMPLETED'
        AND NOT ${sqlAdelantado('p', 'o', tz)}
        AND o.status NOT IN ('CANCELLED', 'DELETED')
        AND ${sqlOrdenSinTarjetasTexto('p."orderId"')}
        AND ${sqlPaymentIsNotReservationPrepayment('p').sql}
        AND ${sqlNoEsAjusteDeLaApp('p').sql}
      GROUP BY 1, 2
    `,
      venueIds,
      desde,
      hasta,
    ),
    // Copia de `paymentAggregateRows` de `getBasicMetricsData`; los compara `ventasPorSucursal.integration.test.ts`. `<> 'REFUND'`
    // deja fuera los cobros viejos sin tipo, igual que allá.
    prisma.$queryRawUnsafe<Array<Llave & { cobrado: Suma; vendido: Suma; cobros: number; num_ventas: number }>>(
      `
      SELECT c."venueId", c.cubeta, SUM(c.amount) AS cobrado, COUNT(*)::int AS cobros,
             SUM(c.amount) FILTER (WHERE NOT c.de_encargo) AS vendido,
             (COUNT(*) FILTER (WHERE c.primero_de_su_venta AND NOT c.de_encargo))::int AS num_ventas
      FROM (
      SELECT p."venueId", ${sqlCubeta(cubeta, tz, 'p')} AS cubeta, p.amount, o."workOrderId" IS NOT NULL AS de_encargo,
             ROW_NUMBER() OVER (PARTITION BY p."orderId" ORDER BY ${sqlHoraReal('p')}, p.id) = 1 AS primero_de_su_venta
      FROM "Payment" p
      JOIN "Order" o ON o.id = p."orderId"
      WHERE p."venueId" = ANY($1::text[])
        AND ${rango('p')}
        AND p.status = 'COMPLETED'
        AND p.type <> 'REFUND'
        AND o.status <> 'CANCELLED'
        AND ${sqlOrdenSinTarjetasTexto('p."orderId"')}
        AND ${sqlPaymentIsNotExchangeCredit('p').sql}
        AND ${sqlPaymentIsNotReservationPrepayment('p').sql}
      ) c
      GROUP BY 1, 2
    `,
      venueIds,
      desde,
      hasta,
    ),
    encargosPorCubeta(venueIds, tz, desde, hasta, alias => sqlCubeta(cubeta, tz, alias)),
  ])

  const filas = new Map<string, FilaDeVentas>()
  const fila = ({ venueId, cubeta: c }: Llave): FilaDeVentas => {
    const llave = `${venueId}|${c}`
    if (!filas.has(llave)) filas.set(llave, { venueId, cubeta: c, ...EN_CERO })
    return filas.get(llave)!
  }
  for (const r of cuentas) {
    const { grossSales, discounts } = foldGiveawaysIntoSummary(
      { grossSales: Number(r.ventas ?? 0), items: null, discounts: Number(r.descuentos ?? 0) },
      Number(r.promos_centavos ?? 0),
      Number(r.cortesias ?? 0),
    )
    const f = fila(r)
    f.grossSales = centavos(grossSales) / 100
    f.discounts = centavos(discounts) / 100
    f.unpaid = centavos(r.sin_cobrar) / 100
  }
  for (const r of reembolsos) fila(r).refunds = centavos(r.reembolsos) / 100
  for (const r of cobros) {
    const salesAmount = centavos(r.vendido) / 100
    Object.assign(fila(r), { charged: centavos(r.cobrado) / 100, transactions: r.cobros, salesCount: r.num_ventas, salesAmount })
  }
  for (const e of encargos) {
    const f = fila(e)
    f.salesCount += e.numero
    f.salesAmount = (centavos(f.salesAmount) + centavos(e.ventas)) / 100
  }
  for (const f of filas.values()) f.netSales = (centavos(f.grossSales) - centavos(f.discounts) - centavos(f.refunds)) / 100
  return [...filas.values()]
}

/** Suma en centavos enteros: en pesos, 0.1 + 0.2 ya no es 0.3. */
export function sumarFilas(filas: FilaDeVentas[]): Totales {
  const total = { ...EN_CERO }
  for (const f of filas) {
    total.transactions += f.transactions
    total.salesCount += f.salesCount
    for (const k of IMPORTES) total[k] += centavos(f[k])
  }
  for (const k of IMPORTES) total[k] /= 100
  return total
}

/**
 * Cuándo se hizo el último cobro de cada sucursal (la hora del aparato si la hay); la que nunca ha cobrado no viene.
 *
 * El último en LLEGAR sale del índice (`venueId, status, createdAt`), pero puede ser una venta vieja que esperó internet: la más reciente
 * está entre lo que llegó un poco antes. Más atrás que el margen, ninguna puede ganarle.
 */
export async function ultimaVentaPorSucursal(venueIds: string[]): Promise<Map<string, Date>> {
  if (venueIds.length === 0) return new Map()
  const esVenta = `p."venueId" = v.id AND p.status = 'COMPLETED' AND p.type IS DISTINCT FROM 'REFUND'`
  const horas = (MARGEN_DE_LECTURA_MS + MARGEN_DE_LECTURA_ANTES_MS) / (60 * 60 * 1000)
  const filas = await prisma.$queryRawUnsafe<Array<{ venueId: string; ultima: Date }>>(
    `
    SELECT v.id AS "venueId", hecha.ultima
    FROM unnest($1::text[]) AS v(id)
    CROSS JOIN LATERAL (
      SELECT p."createdAt" FROM "Payment" p WHERE ${esVenta} ORDER BY p."createdAt" DESC LIMIT 1
    ) llego
    CROSS JOIN LATERAL (
      SELECT MAX(${sqlHoraReal('p')}) AS ultima FROM "Payment" p
      WHERE ${esVenta} AND p."createdAt" >= llego."createdAt" - INTERVAL '${horas} hours'
    ) hecha
  `,
    venueIds,
  )
  return new Map(filas.map(f => [f.venueId, f.ultima]))
}
