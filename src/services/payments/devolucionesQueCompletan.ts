import { Prisma } from '@prisma/client'
import { sqlPaymentIsNotExchangeCredit } from '../exchanges/exchangeMarks'
import { sqlNoEsDelMedioSaldoAFavor } from '../storeCredit/saldoAFavorEnLectores'
import { esDevolucionTotal } from './proyeccionMonetaria'

/**
 * De cada cobro (id → lo cobrado, base + propina), la devolución que lo completa: ella sola o la última de varias. Es la que regresa la cuota
 * fija de la comisión, una sola vez (founder, 31-dic-2026: hz:52f90cc6:D4, docs/audit/2026-12-31-cuota-fija-en-partes).
 *
 * Se suma lo devuelto HASTA cada una, en el orden en que se registraron. Cada devolución nace con la fila de su cobro bloqueada y con fecha
 * posterior a la anterior, así que lo acumulado hasta ella ya no cambia: no importa cuándo, ni en qué orden, se calcule su comisión. Sólo
 * cuenta lo que regresó por donde se cobró: ni el saldo a favor ni el crédito de un cambio (los mismos filtros que `reembolsosConTrabajoPendiente`).
 */
export async function devolucionesQueCompletan(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  venueId: string,
  cobrado: ReadonlyMap<string, number>,
): Promise<Set<string>> {
  if (cobrado.size === 0) return new Set()
  const filas = await db.$queryRaw<{ id: string; originalPaymentId: string; devuelto: Prisma.Decimal }[]>`
    SELECT r."id", r."processorData"->>'originalPaymentId' AS "originalPaymentId",
           -SUM(r."amount" + r."tipAmount") OVER (PARTITION BY r."processorData"->>'originalPaymentId' ORDER BY r."createdAt", r."id") AS "devuelto"
    FROM "Payment" r
    WHERE r."venueId" = ${venueId}
      AND r."type" = 'REFUND'
      AND r."status" = 'COMPLETED'
      AND r."processorData"->>'originalPaymentId' = ANY(${[...cobrado.keys()]}::text[])
      AND ${sqlPaymentIsNotExchangeCredit('r')}
      AND ${sqlNoEsDelMedioSaldoAFavor('r')}`
  return new Set(filas.filter(f => esDevolucionTotal(Number(f.devuelto), cobrado.get(f.originalPaymentId)!)).map(f => f.id))
}
