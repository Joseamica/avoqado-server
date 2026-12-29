/**
 * hz:57ef22f9:D6 — el abono que se devolvió mientras la cuenta todavía debía (`Payment.reopenedAmount`, `saldoReabiertoAlReembolsar.ts`).
 * Ese dinero volvió a deberse: ni pagó la venta ni devolverlo la deshizo. Al facturar no suma a lo cobrado, no decide la forma de pago ni el
 * comercio, y su reembolso no es una devolución de la venta (no lleva nota de crédito). Contarlo dejaba sin factura a una cuenta de $1,000
 * con un abono de $300 devuelto («no coincide con lo cobrado ($1,300.00)»).
 */
import { Prisma } from '@prisma/client'

type Db = Pick<Prisma.TransactionClient, '$queryRaw'>

const aCentavos = (d: unknown) => Math.round(Number(d ?? 0) * 100)

/** Las órdenes con sus cobros elegibles ya sin los abonos devueltos: cada uno se le quita al cobro que se devolvió, y si llega a $0 sale. */
export async function sinAbonosDevueltos<T extends { id: string; payments: Array<{ id?: string; amount?: any }> }>(
  db: Db,
  venueId: string,
  ordenes: T[],
): Promise<T[]> {
  if (!ordenes.length) return ordenes
  const abonos = await db.$queryRaw<Array<{ orderId: string; cobroId: string | null; cents: bigint | number }>>`
    SELECT "orderId", "processorData"->>'originalPaymentId' AS "cobroId", (SUM("reopenedAmount") * 100)::bigint AS cents
    FROM "Payment"
    WHERE "venueId" = ${venueId} AND "orderId" = ANY(${ordenes.map(o => o.id)}::text[])
      AND type = 'REFUND' AND status = 'COMPLETED' AND "reopenedAmount" > 0
    GROUP BY 1, 2`
  if (!abonos.length) return ordenes
  return ordenes.map(o => {
    const suyos = abonos.filter(a => a.orderId === o.id)
    if (!suyos.length) return o
    const quedan = o.payments.map(p => ({ p, cents: aCentavos(p.amount) }))
    for (const a of suyos) {
      let falta = Number(a.cents)
      // Primero su propio cobro; lo que no quepa ahí, en los demás: el total nunca queda arriba de lo que de verdad pagó la venta.
      for (const q of [...quedan].sort((x, y) => Number(y.p.id === a.cobroId) - Number(x.p.id === a.cobroId))) {
        const quita = Math.min(falta, Math.max(0, q.cents))
        q.cents -= quita
        falta -= quita
      }
    }
    return {
      ...o,
      payments: quedan.flatMap(({ p, cents }) =>
        cents === aCentavos(p.amount) ? [p] : cents > 0 ? [{ ...p, amount: new Prisma.Decimal(cents).div(100) }] : [],
      ),
    }
  })
}

/**
 * ¿La factura salió ya SIN el abono de este reembolso? Sí, si lo que se selló como cobrado de la venta no pasa de lo que la pagó. Si pasa, el
 * abono iba adentro (se facturó antes de devolverlo) y su nota de crédito sí corresponde. Sin ese dato, como antes: se deja acreditar.
 */
export async function abonoFueraDeLaFactura(
  db: Db,
  venueId: string,
  reembolso: { orderId: string; reopenedAmount: unknown },
  original: { entrada: unknown },
): Promise<boolean> {
  if (aCentavos(reembolso.reopenedAmount) <= 0) return false
  const e = original.entrada as { paidCents?: unknown; ordenes?: Array<{ orderId?: string; paidCents?: unknown }> } | null
  const sellado = Array.isArray(e?.ordenes) ? e.ordenes.find(o => o?.orderId === reembolso.orderId)?.paidCents : e?.paidCents
  if (typeof sellado !== 'number') return false
  const [{ cents }] = await db.$queryRaw<Array<{ cents: bigint | number }>>`
    SELECT (COALESCE(SUM(CASE WHEN type = 'REFUND' THEN -COALESCE("reopenedAmount", 0) ELSE amount END), 0) * 100)::bigint AS cents
    FROM "Payment"
    WHERE "venueId" = ${venueId} AND "orderId" = ${reembolso.orderId} AND status = 'COMPLETED'
      AND (type IS NULL OR type IN ('REGULAR', 'FAST', 'REFUND'))`
  return sellado <= Number(cents)
}
