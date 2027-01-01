/**
 * Lo cobrado por adelantado que NO es venta del Resumen de ventas (carril G, hz:fefa11b6:D5, 22-nov-2026).
 *
 * Dos entradas de dinero no crean `Order` ni `Payment`, así que el reporte no las veía en ningún lado:
 * - el paquete de clases comprado en línea (`fulfillPurchase`, webhook de Stripe Connect): única que llena `stripeCheckoutSessionId`.
 *   El paquete vendido en la caja pasa por una cuenta (`fulfillCreditPacksForOrder`, `sellPackInPerson`) y ya está en ventas;
 * - el depósito de una reserva (`Reservation.depositAmount`, cobrado por Stripe): sólo marca `depositStatus = PAID` y `depositPaidAt`.
 *
 * Son anticipos (decisión del founder del 22-nov, hz:fefa11b6:D5 «A»): como «Tarjetas de regalo cargadas» y como el «Deferred» de
 * Square y Toast, renglones informativos aparte, por la fecha en que se cobraron, FUERA de ventas y de «Neto cobrado». Contarlos como
 * venta al usarse (la clase tomada, la reserva que llega) es un proyecto aparte.
 *
 * - Paquetes: en pesos; los de otra moneda aparte, nunca sumados (Codex r2 #5). Por `purchasedAt`, la hora en que Avoqado recibió la confirmación del pago (el aviso de Stripe llega segundos después;
 *   si tarda, puede caer al día siguiente: no se guarda la hora del cargo, Codex r1 #8). Todos los estados: el «reembolsado» del
 *   panel sólo marca, no regresa dinero (`creditPack.dashboard.service`), y no guarda cuándo.
 * - Depósitos: lo cobrado en el rango (`depositPaidAt`) menos lo devuelto en el rango (`REFUNDED` + `depositRefundedAt`), con el
 *   conteo de los cobrados. Uno perdido por no-show (`FORFEITED`) o en disputa conserva su cobro. Sin `depositPaidAt` no hay fecha
 *   de cobro y no se cuenta.
 *
 * El tercero sí tiene cuenta y cobros: los abonos de un encargo antes de su venta (`encargosDelPeriodo`).
 */
import { sqlDevueltoDeLoCobradoDeMas } from '@/services/dashboard/devueltoDeLoCobradoDeMas'
import { sqlAdelantado, sqlCuentaQueEsVenta, sqlLoQueCobraLaCuenta, sqlNoEsAjusteDeLaApp } from '@/services/dashboard/salesSummaryPoblacion'
import { sqlCobroNoEsSaldoDeRegaloTexto, sqlOrdenSinTarjetasTexto } from '@/services/giftCards/giftCardMarks'
import { sqlPaymentIsNotReservationPrepayment } from '@/services/reservation/reservationPrepaymentMarks'
import { sqlRangoHoraReal } from '@/services/shared/horaRealDelAparato'
import prisma from '@/utils/prismaClient'
import { utcTs, utcTsParam } from '@/utils/sqlDates'

export interface PrepaidOutsideSales {
  /** Paquetes en pesos (los del reporte). */
  packagesSoldOnline: number
  packagesSoldOnlineCount: number
  /**
   * Paquetes cobrados en OTRA moneda (el panel deja crear paquetes en USD): nunca se suman a los pesos (Codex r2 #5). Sólo si hay.
   * La moneda es la del paquete hoy: la compra no guarda la suya (guardarla pide tocar el esquema).
   */
  packagesSoldOnlineOtherCurrencies?: Array<{ currency: string; amount: number; count: number }>
  /** Cobrado en el rango menos lo devuelto en el rango (neto). */
  reservationDeposits: number
  /** Cuántos depósitos se cobraron en el rango. */
  reservationDepositsCount: number
  /** Lo devuelto en el rango (de depósitos de cualquier día): con él, un cobro y su devolución del mismo día no desaparecen ($0 neto). */
  reservationDepositsRefunded: number
}

const round2 = (n: number) => Math.round(n * 100) / 100

export async function computePrepaidOutsideSales(
  venueId: string,
  start: Date,
  end: Date,
  db: Pick<typeof prisma, '$queryRaw'> = prisma,
): Promise<PrepaidOutsideSales> {
  const [paquetes, depositos] = await Promise.all([
    db.$queryRaw<Array<{ moneda: string; importe: string; cuantos: number }>>`
      SELECT UPPER(COALESCE(NULLIF(cp.currency, ''), 'MXN')) AS moneda, COALESCE(SUM(cpp."amountPaid"), 0)::text AS importe, COUNT(*)::int AS cuantos
      FROM "CreditPackPurchase" cpp
      JOIN "CreditPack" cp ON cp.id = cpp."creditPackId"
      WHERE cpp."venueId" = ${venueId}
        AND cpp."stripeCheckoutSessionId" IS NOT NULL
        AND cpp."purchasedAt" >= ${utcTs(start)}
        AND cpp."purchasedAt" <= ${utcTs(end)}
      GROUP BY 1
      ORDER BY 1
    `,
    // El filtro por `depositStatus` (sólo los que alguna vez se cobraron) deja que Postgres use su índice: casi ninguna reserva lleva
    // depósito, así que no recorre las reservas del negocio.
    db.$queryRaw<Array<{ cobrado: string; cuantos: number; devuelto: string }>>`
      SELECT
        COALESCE(SUM("depositAmount") FILTER (WHERE "depositPaidAt" >= ${utcTs(start)} AND "depositPaidAt" <= ${utcTs(end)}), 0)::text AS cobrado,
        (COUNT(*) FILTER (WHERE "depositPaidAt" >= ${utcTs(start)} AND "depositPaidAt" <= ${utcTs(end)}))::int AS cuantos,
        COALESCE(SUM("depositAmount") FILTER (
          WHERE "depositStatus" = 'REFUNDED' AND "depositRefundedAt" >= ${utcTs(start)} AND "depositRefundedAt" <= ${utcTs(end)}
        ), 0)::text AS devuelto
      FROM "Reservation"
      WHERE "venueId" = ${venueId}
        AND "depositStatus" IN ('PAID', 'REFUNDED', 'FORFEITED', 'DISPUTED')
        AND "depositAmount" IS NOT NULL
        AND (
          ("depositPaidAt" >= ${utcTs(start)} AND "depositPaidAt" <= ${utcTs(end)})
          OR ("depositRefundedAt" >= ${utcTs(start)} AND "depositRefundedAt" <= ${utcTs(end)})
        )
    `,
  ])
  const pesos = paquetes.find(p => p.moneda === 'MXN')
  const otras = paquetes
    .filter(p => p.moneda !== 'MXN')
    .map(p => ({ currency: p.moneda, amount: round2(Number(p.importe)), count: Number(p.cuantos) }))
  return {
    packagesSoldOnline: round2(Number(pesos?.importe ?? 0)),
    packagesSoldOnlineCount: Number(pesos?.cuantos ?? 0),
    ...(otras.length > 0 ? { packagesSoldOnlineOtherCurrencies: otras } : {}),
    reservationDeposits: round2(Number(depositos[0]?.cobrado ?? 0) - Number(depositos[0]?.devuelto ?? 0)),
    reservationDepositsCount: Number(depositos[0]?.cuantos ?? 0),
    reservationDepositsRefunded: round2(Number(depositos[0]?.devuelto ?? 0)),
  }
}

/** Los encargos de una sucursal en un rango, en pesos. */
interface EncargosDelPeriodo {
  /** Los que quedaron pagados en el rango: con su descuento y sin propina, como las ventas de la cabecera. */
  ventas: number
  numero: number
  /** Lo devuelto en el rango de los que ya eran venta. En positivo. */
  devueltoDeVentas: number
  devolucionesDeVentas: number
  /** Lo que entró antes de su venta, con propina y menos lo devuelto: puede ser negativo. */
  abonos: number
  /** Cuántos abonos entraron, y cuánto se devolvió de ellos (en positivo). */
  abonosNumero: number
  abonosDevueltos: number
  /** Cuántas devoluciones de abonos hubo, y la propina que traen esos abonos (menos la devuelta). */
  abonosDevoluciones: number
  abonosPropina: number
  /** El importe de TODOS sus cobros, sin propina y menos lo devuelto: abonos y saldos. */
  cobrado: number
}

type EncargosDeUnaCubeta = EncargosDelPeriodo & { venueId: string; cubeta: string }

const SIN_ENCARGOS: EncargosDelPeriodo = {
  ventas: 0,
  numero: 0,
  devueltoDeVentas: 0,
  devolucionesDeVentas: 0,
  abonos: 0,
  abonosNumero: 0,
  abonosDevueltos: 0,
  abonosDevoluciones: 0,
  abonosPropina: 0,
  cobrado: 0,
}
const CIFRAS = Object.keys(SIN_ENCARGOS) as (keyof EncargosDelPeriodo)[]

export function sumarEncargos(filas: Iterable<EncargosDelPeriodo>): EncargosDelPeriodo {
  const total = { ...SIN_ENCARGOS }
  for (const f of filas) for (const c of CIFRAS) total[c] = round2(total[c] + f[c])
  return total
}

/**
 * Lo que se le suma a quien suma COBROS (con sus devoluciones restadas) para que diga ventas: salen los de encargos y entra lo que
 * vendieron. Sus propinas y el número de cobros sólo pierden los abonos. Sin encargos, ceros.
 */
export const ajusteDeEncargos = (e: EncargosDelPeriodo) => ({
  importe: round2(e.ventas - e.devueltoDeVentas - e.cobrado),
  cobros: 0 - e.abonosNumero - e.abonosDevoluciones,
  propinas: 0 - e.abonosPropina,
})

/** Para el asistente: sus abonos, sólo si se movió alguno. */
export const abonosDeEncargos = (e: EncargosDelPeriodo): { workOrderAdvances?: number } =>
  e.abonosNumero || e.abonosDevoluciones ? { workOrderAdvances: e.abonos } : {}

/** Lo que un rango debe a los encargos, un renglón por sucursal aunque no tenga ninguno. */
export async function encargosDelPeriodo(
  venueIds: string[],
  zona: string,
  from: Date,
  to: Date,
  db: Pick<typeof prisma, '$queryRawUnsafe'> = prisma,
): Promise<Map<string, EncargosDelPeriodo>> {
  const filas = new Map((await encargosPorCubeta(venueIds, zona, from, to, () => `''`, db)).map(f => [f.venueId, f]))
  return new Map(venueIds.map(id => [id, sumarEncargos(filas.has(id) ? [filas.get(id)!] : [])]))
}

/** Los de `encargosPorCubeta`, con cada sucursal en su zona y sus límites: una consulta por combinación, nunca una por sucursal. */
export async function encargosPorVentana(
  ventanas: ReadonlyArray<{ venueId: string; timezone: string; start: Date; end: Date }>,
  cubeta: (alias: 'o' | 'p') => string = () => `''`,
): Promise<EncargosDeUnaCubeta[]> {
  const grupos = new Map<string, (typeof ventanas)[number][]>()
  for (const v of ventanas) {
    const llave = `${v.timezone}|${+v.start}|${+v.end}`
    grupos.set(llave, [...(grupos.get(llave) ?? []), v])
  }
  const leer = (g: (typeof ventanas)[number][]) =>
    encargosPorCubeta(
      g.map(v => v.venueId),
      g[0].timezone,
      g[0].start,
      g[0].end,
      cubeta,
    )
  return (await Promise.all([...grupos.values()].map(leer))).flat()
}

/** El mismo rango para todas, cada una con su zona. */
export const encargosDeSucursales = (venues: { id: string; timezone: string }[], start: Date, end: Date) =>
  encargosPorVentana(venues.map(({ id: venueId, timezone }) => ({ venueId, timezone, start, end })))

/**
 * Los encargos de un rango por sucursal y por cubeta (hora, día, mes…), sin renglón para la que no tuvo. `cubeta` da el SQL de la hora real
 * de `o` (la cuenta) o de `p` (el cobro): la venta cae en la de su fecha y cada cobro en la suya. Las sucursales de una llamada comparten
 * zona y límites. Ventas y reembolsos llevan las condiciones de la cabecera del Resumen, que ya los trae dentro.
 */
export async function encargosPorCubeta(
  venueIds: string[],
  zona: string,
  from: Date,
  to: Date,
  cubeta: (alias: 'o' | 'p') => string,
  db: Pick<typeof prisma, '$queryRawUnsafe'> = prisma,
): Promise<EncargosDeUnaCubeta[]> {
  if (venueIds.length === 0) return []
  const rango = (alias: string) => sqlRangoHoraReal(alias, utcTsParam(2), utcTsParam(3))
  const filas = await db.$queryRawUnsafe<Array<{ venueId: string; cubeta: string } & Record<keyof EncargosDelPeriodo, unknown>>>(
    `
    SELECT f."venueId", f.cubeta,
           SUM(f.venta) AS ventas,
           COUNT(f.venta) AS numero,
           SUM(f.devuelto) FILTER (WHERE f.que = 'REEMBOLSO') AS "devueltoDeVentas",
           COUNT(*) FILTER (WHERE f.que = 'REEMBOLSO' AND f.reabierto <= 0 AND f.devuelto > 0) AS "devolucionesDeVentas",
           SUM(f.movido + f.propina) FILTER (WHERE f.que IN ('ABONO', 'ABONO DEVUELTO')) AS abonos,
           COUNT(*) FILTER (WHERE f.que = 'ABONO') AS "abonosNumero",
           SUM(-f.movido - f.propina) FILTER (WHERE f.que = 'ABONO DEVUELTO') AS "abonosDevueltos",
           COUNT(*) FILTER (WHERE f.que = 'ABONO DEVUELTO') AS "abonosDevoluciones",
           SUM(f.propina) FILTER (WHERE f.que IN ('ABONO', 'ABONO DEVUELTO')) AS "abonosPropina",
           SUM(f.movido) AS cobrado
    FROM (
      SELECT o."venueId", ${cubeta('o')} AS cubeta, ${sqlLoQueCobraLaCuenta('o')} AS venta, NULL AS que, NULL::numeric AS movido,
             NULL::numeric AS propina, NULL::numeric AS devuelto, NULL::numeric AS reabierto
      FROM "Order" o
      WHERE o."workOrderId" IS NOT NULL AND o."venueId" = ANY($1::text[]) AND ${rango('o')} AND ${sqlCuentaQueEsVenta('o')}
      UNION ALL
      SELECT o."venueId", ${cubeta('p')}, NULL,
             CASE WHEN ${sqlAdelantado('p', 'o', zona)} THEN (CASE WHEN p.type = 'REFUND' THEN 'ABONO DEVUELTO' ELSE 'ABONO' END)
                  WHEN p.type = 'REFUND' AND o.status NOT IN ('CANCELLED', 'DELETED') AND ${sqlOrdenSinTarjetasTexto('o.id')}
                    AND ${sqlPaymentIsNotReservationPrepayment('p').sql} AND ${sqlNoEsAjusteDeLaApp('p').sql} THEN 'REEMBOLSO' END,
             p.amount, p."tipAmount",
             ABS(p.amount) - COALESCE(p."reopenedAmount", 0) - (CASE WHEN p.type = 'REFUND' THEN ${sqlDevueltoDeLoCobradoDeMas('p')} ELSE 0 END),
             COALESCE(p."reopenedAmount", 0)
      FROM "Order" o
      JOIN "Payment" p ON p."orderId" = o.id
      WHERE o."workOrderId" IS NOT NULL AND o."venueId" = ANY($1::text[]) AND ${rango('p')} AND p.status = 'COMPLETED'
    ) f
    GROUP BY 1, 2
  `,
    venueIds,
    from,
    to,
  )
  return filas.map(f => ({
    venueId: f.venueId,
    cubeta: f.cubeta,
    ...(Object.fromEntries(CIFRAS.map(c => [c, round2(Number(f[c] ?? 0))])) as unknown as EncargosDelPeriodo),
  }))
}

/**
 * Los abonos de encargos por forma de pago, para quien suma los COBROS del rango sin los de cuentas canceladas y quiere decir ventas: cada
 * uno se quita del día en que entró y se pone en el de su venta. El saldo y lo devuelto después ya están en su día. Sin encargos, nada.
 * `workOrderPayments`, sólo si los hay: los que entraron en el rango y ahí todavía no son venta, con propina y menos lo devuelto.
 */
export async function abonosPorFormaDePago(venueId: string, zona: string, from: Date, to: Date) {
  const rango = (alias: string) => sqlRangoHoraReal(alias, utcTsParam(2), utcTsParam(3))
  const filas = await prisma.$queryRawUnsafe<
    Array<{ method: string; amount: number; count: number; abonos: number | null; numero: number }>
  >(
    `
    SELECT CASE WHEN ${sqlCobroNoEsSaldoDeRegaloTexto('p')} THEN p.method::text ELSE 'GIFT_CARD' END AS method,
           SUM(p.amount * (es.venta::int - es.cobro::int))::float8 AS amount,
           SUM(es.venta::int - es.cobro::int)::int AS count,
           SUM(p.amount + p."tipAmount") FILTER (WHERE es.abono)::float8 AS abonos,
           COUNT(*) FILTER (WHERE es.abono AND p.type IS DISTINCT FROM 'REFUND')::int AS numero
    FROM "Order" o
    JOIN "Payment" p ON p."orderId" = o.id
    CROSS JOIN LATERAL (SELECT (${rango('o')} AND ${sqlCuentaQueEsVenta('o')}) AS venta, (${rango('p')}) AS entro OFFSET 0) en
    CROSS JOIN LATERAL (SELECT en.venta, (en.entro AND o.status <> 'CANCELLED') AS cobro, (en.entro AND NOT en.venta) AS abono) es
    WHERE o."workOrderId" IS NOT NULL AND o."venueId" = $1 AND p.status = 'COMPLETED' AND ${sqlAdelantado('p', 'o', zona)}
      AND (en.venta OR en.entro)
    GROUP BY 1
  `,
    venueId,
    from,
    to,
  )
  const abonos = filas.filter(f => f.abonos !== null)
  const total = round2(abonos.reduce((t, f) => t + f.abonos!, 0))
  const count = abonos.reduce((t, f) => t + f.numero, 0)
  return { porForma: filas, ...(abonos.length > 0 ? { workOrderPayments: { total, count } } : {}) }
}
