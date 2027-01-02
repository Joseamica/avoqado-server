/**
 * hz:57ef22f9:D6 — el abono que se devolvió mientras la cuenta todavía debía (`Payment.reopenedAmount`, `saldoReabiertoAlReembolsar.ts`).
 * Ese dinero volvió a deberse: ni pagó la venta ni devolverlo la deshizo. Al facturar no suma a lo cobrado, no decide la forma de pago ni el
 * comercio, y su reembolso no es una devolución de la venta (no lleva nota de crédito). Contarlo dejaba sin factura a una cuenta de $1,000
 * con un abono de $300 devuelto («no coincide con lo cobrado ($1,300.00)»).
 *
 * La factura GUARDA qué reembolsos dejó fuera (`abonosDevueltos`, en la entrada individual y en cada ticket de la global). Sin la marca, el
 * abono iba adentro: se devolvió después de facturar, o la factura es de antes de este cambio; su nota corresponde como siempre.
 */
import { Prisma } from '@prisma/client'
import { utcTs } from '../../utils/sqlDates'
import type { ClosedPeriod } from './globalPeriod'

type Db = Pick<Prisma.TransactionClient, '$queryRaw'>

const aCentavos = (d: unknown) => Math.round(Number(d ?? 0) * 100)

/** Los cobros menos lo que se devolvió de cada uno; el que llega a $0 sale. */
function menosLoDevuelto<P extends { id?: string; amount?: any }>(
  cobros: P[],
  devoluciones: Array<{ cobroId: string | null; devuelto: unknown }>,
): P[] {
  const quedan = cobros.map(p => ({ p, cents: aCentavos(p.amount) }))
  for (const d of devoluciones) {
    let falta = aCentavos(d.devuelto)
    // Primero su propio cobro; lo que no quepa ahí, en los demás: el total nunca queda arriba de lo que de verdad pagó la venta.
    for (const q of [...quedan].sort((x, y) => Number(y.p.id === d.cobroId) - Number(x.p.id === d.cobroId))) {
      const quita = Math.min(falta, Math.max(0, q.cents))
      q.cents -= quita
      falta -= quita
    }
  }
  return quedan.flatMap(({ p, cents }) =>
    cents === aCentavos(p.amount) ? [p] : cents > 0 ? [{ ...p, amount: new Prisma.Decimal(cents).div(100) }] : [],
  )
}

/**
 * hz:57ef22f9:D13 — lo que QUEDÓ pagado de la venta tras sus devoluciones: dice la forma de pago de la factura que sale sólo por lo que el
 * cliente se quedó. `cobros` ya viene sin los abonos que volvieron a deberse (`sinAbonosDevueltos`); aquí esa parte no se resta otra vez.
 */
export async function loQueQuedoPagado<P extends { id?: string; amount?: any }>(
  db: Db,
  venueId: string,
  orderId: string,
  cobros: P[],
): Promise<P[]> {
  const devoluciones = await db.$queryRaw<Array<{ cobroId: string | null; devuelto: unknown }>>`
    SELECT "processorData"->>'originalPaymentId' AS "cobroId", SUM(ABS(amount) - COALESCE("reopenedAmount", 0)) AS devuelto
    FROM "Payment"
    WHERE "venueId" = ${venueId} AND "orderId" = ${orderId} AND type = 'REFUND' AND status = 'COMPLETED'
    GROUP BY 1
    ORDER BY 1 NULLS LAST`
  return menosLoDevuelto(cobros, devoluciones)
}

/**
 * Las órdenes con sus cobros elegibles ya sin los abonos devueltos: cada uno se le quita al cobro que se devolvió, y si llega a $0 sale. La
 * orden que tuvo alguno trae en `abonosDevueltos` los ids de esos reembolsos.
 */
export async function sinAbonosDevueltos<T extends { id: string; payments: Array<{ id?: string; amount?: any }> }>(
  db: Db,
  venueId: string,
  ordenes: T[],
): Promise<Array<T & { abonosDevueltos?: string[] }>> {
  if (!ordenes.length) return ordenes
  const abonos = await db.$queryRaw<Array<{ id: string; orderId: string; cobroId: string | null; reopenedAmount: unknown }>>`
    SELECT id, "orderId", "processorData"->>'originalPaymentId' AS "cobroId", "reopenedAmount"
    FROM "Payment"
    WHERE "venueId" = ${venueId} AND "orderId" = ANY(${ordenes.map(o => o.id)}::text[])
      AND type = 'REFUND' AND status = 'COMPLETED' AND "reopenedAmount" > 0
    ORDER BY "createdAt", id`
  if (!abonos.length) return ordenes
  return ordenes.map(o => {
    const suyos = abonos.filter(a => a.orderId === o.id)
    if (!suyos.length) return o
    return {
      ...o,
      abonosDevueltos: suyos.map(a => a.id),
      payments: menosLoDevuelto(
        o.payments,
        suyos.map(a => ({ cobroId: a.cobroId, devuelto: a.reopenedAmount })),
      ),
    }
  })
}

/**
 * Los cobros de las ventas del periodo que se devolvieron COMPLETOS y volvieron a deberse: no dicen de qué RFC es la venta ni si tiene
 * efectivo (`dondePertenece`). Uno devuelto en parte sí cuenta: el resto pagó la venta.
 * ponytail: la lista viaja como parámetros, ~6 por cobro; con más de ~5,400 en UN periodo de UNA sucursal, Postgres rechaza la consulta y la
 * global no sale (falla sin timbrar nada). Si una sucursal se acerca, excluirlos dentro del SQL.
 */
export async function cobrosVueltosADeber(
  db: Db,
  venueId: string,
  period: Pick<ClosedPeriod, 'periodStart' | 'periodEnd'>,
  conEncargos: boolean,
): Promise<string[]> {
  const enElPeriodo = (columna: Prisma.Sql) =>
    Prisma.sql`${columna} >= ${utcTs(period.periodStart)} AND ${columna} < ${utcTs(period.periodEnd)}`
  // La de un encargo es del periodo de su venta (`ventanaFiscal`), aunque todos sus cobros sean de antes.
  const deEncargo = conEncargos
    ? Prisma.sql`OR EXISTS (
        SELECT 1 FROM "Order" o
        WHERE o.id = r."orderId" AND o."workOrderId" IS NOT NULL AND ${enElPeriodo(Prisma.sql`o."createdAt"`)}
      )`
    : Prisma.empty
  const filas = await db.$queryRaw<Array<{ id: string }>>`
    SELECT c.id
    FROM "Payment" r
    JOIN "Payment" c ON c.id = r."processorData"->>'originalPaymentId' AND c."orderId" = r."orderId"
    WHERE r."venueId" = ${venueId} AND r.type = 'REFUND' AND r.status = 'COMPLETED' AND r."reopenedAmount" > 0
      AND (EXISTS (
        SELECT 1 FROM "Payment" u
        WHERE u."orderId" = r."orderId" AND u.status = 'COMPLETED' AND ${enElPeriodo(Prisma.sql`u."createdAt"`)}
      ) ${deEncargo})
    GROUP BY c.id, c.amount
    HAVING SUM(r."reopenedAmount") >= c.amount`
  return filas.map(f => f.id)
}

/** La marca, como la leen los validadores de las dos entradas: ausente o una lista de ids. */
export const abonosDevueltosValidos = (x: unknown): x is string[] | undefined =>
  x === undefined || (Array.isArray(x) && x.every(id => typeof id === 'string' && id.length > 0))

/** ¿La factura (individual o global) salió ya SIN el abono de este reembolso? Lo dice su marca. */
export function abonoFueraDeLaFactura(entrada: unknown, reembolso: { id: string; orderId: string }): boolean {
  type Marca = { orderId?: string; abonosDevueltos?: unknown }
  const e = entrada as (Marca & { ordenes?: Marca[] }) | null
  const suya = Array.isArray(e?.ordenes) ? e.ordenes.find(o => o?.orderId === reembolso.orderId) : e
  return Array.isArray(suya?.abonosDevueltos) && suya.abonosDevueltos.includes(reembolso.id)
}

/** Los abonos que esa global dejó fuera de su ticket. */
export async function abonosFueraDeLaGlobal(db: Db, globalId: string, orderId: string): Promise<string[]> {
  const filas = await db.$queryRaw<Array<{ id: string }>>`
    SELECT jsonb_array_elements_text(o->'abonosDevueltos') AS id
    FROM "Cfdi" g, jsonb_array_elements(g.entrada->'ordenes') o
    WHERE g.id = ${globalId} AND jsonb_typeof(g.entrada->'ordenes') = 'array' AND o->>'orderId' = ${orderId} AND o ? 'abonosDevueltos'`
  return filas.map(f => f.id)
}
