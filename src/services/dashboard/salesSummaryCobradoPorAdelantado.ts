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
import { sqlOrdenSinTarjetasTexto } from '@/services/giftCards/giftCardMarks'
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
export interface EncargosDelPeriodo {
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
}

/**
 * Lo que un rango debe a los encargos, un renglón por sucursal aunque no tenga ninguno. Las de una llamada comparten zona y límites: quien
 * llama las agrupa antes. Ventas y reembolsos llevan las condiciones de la cabecera del Resumen, que ya los trae dentro.
 */
export async function encargosDelPeriodo(
  venueIds: string[],
  zona: string,
  from: Date,
  to: Date,
  db: Pick<typeof prisma, '$queryRawUnsafe'> = prisma,
): Promise<Map<string, EncargosDelPeriodo>> {
  if (venueIds.length === 0) return new Map()
  const rango = (alias: string) => sqlRangoHoraReal(alias, utcTsParam(2), utcTsParam(3))
  const filas = await db.$queryRawUnsafe<Array<{ venueId: string } & Record<keyof EncargosDelPeriodo, unknown>>>(
    `
    SELECT f."venueId",
           SUM(f.venta) AS ventas,
           COUNT(f.venta) AS numero,
           SUM(f.devuelto) FILTER (WHERE f.que = 'REEMBOLSO') AS "devueltoDeVentas",
           COUNT(*) FILTER (WHERE f.que = 'REEMBOLSO' AND f.reabierto <= 0 AND f.devuelto > 0) AS "devolucionesDeVentas",
           SUM(f.movido) FILTER (WHERE f.que IN ('ABONO', 'ABONO DEVUELTO')) AS abonos,
           COUNT(*) FILTER (WHERE f.que = 'ABONO') AS "abonosNumero",
           SUM(-f.movido) FILTER (WHERE f.que = 'ABONO DEVUELTO') AS "abonosDevueltos"
    FROM (
      SELECT o."venueId", ${sqlLoQueCobraLaCuenta('o')} AS venta, NULL AS que, NULL::numeric AS movido, NULL::numeric AS devuelto,
             NULL::numeric AS reabierto
      FROM "Order" o
      WHERE o."workOrderId" IS NOT NULL AND o."venueId" = ANY($1::text[]) AND ${rango('o')} AND ${sqlCuentaQueEsVenta('o')}
      UNION ALL
      SELECT o."venueId", NULL,
             CASE WHEN ${sqlAdelantado('p', 'o', zona)} THEN (CASE WHEN p.type = 'REFUND' THEN 'ABONO DEVUELTO' ELSE 'ABONO' END)
                  WHEN p.type = 'REFUND' AND o.status NOT IN ('CANCELLED', 'DELETED') AND ${sqlOrdenSinTarjetasTexto('o.id')}
                    AND ${sqlPaymentIsNotReservationPrepayment('p').sql} AND ${sqlNoEsAjusteDeLaApp('p').sql} THEN 'REEMBOLSO' END,
             p.amount + p."tipAmount",
             ABS(p.amount) - COALESCE(p."reopenedAmount", 0) - (CASE WHEN p.type = 'REFUND' THEN ${sqlDevueltoDeLoCobradoDeMas('p')} ELSE 0 END),
             COALESCE(p."reopenedAmount", 0)
      FROM "Order" o
      JOIN "Payment" p ON p."orderId" = o.id
      WHERE o."workOrderId" IS NOT NULL AND o."venueId" = ANY($1::text[]) AND ${rango('p')} AND p.status = 'COMPLETED'
    ) f
    GROUP BY 1
  `,
    venueIds,
    from,
    to,
  )
  const porSucursal = new Map(filas.map(f => [f.venueId, f]))
  return new Map(
    venueIds.map(id => {
      const de = (cifra: keyof EncargosDelPeriodo) => round2(Number(porSucursal.get(id)?.[cifra] ?? 0))
      return [
        id,
        {
          ventas: de('ventas'),
          numero: de('numero'),
          devueltoDeVentas: de('devueltoDeVentas'),
          devolucionesDeVentas: de('devolucionesDeVentas'),
          abonos: de('abonos'),
          abonosNumero: de('abonosNumero'),
          abonosDevueltos: de('abonosDevueltos'),
        },
      ]
    }),
  )
}
