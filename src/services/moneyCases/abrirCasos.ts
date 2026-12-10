import { Prisma } from '@prisma/client'

/**
 * Bandeja de casos de dinero (hz:38974bf4:D2): un caso es una fila de `MoneyAnomaly` con llave «regla + objeto»
 * (`@@unique([stripeEventId, category])`; `stripeEventId` guarda la llave de cualquier objeto, no sólo de Stripe).
 * El responsable y el plazo los pone la base (defaults), y el negocio, si falta, su disparador.
 */
export type CasoNuevo = {
  category: string
  key: string
  venueId: string | null
  /** Pesos. Nulo cuando la fuente no lo sabe. */
  amount: Prisma.Decimal | string | null
  expectedState: Prisma.InputJsonValue
  observedState: Prisma.InputJsonValue
  reservationId?: string | null
}

/**
 * Abre los casos que no existen todavía (una llave que ya existe se salta: no duplica ni reabre).
 * Devuelve cuántos nacieron. Un error de la base SE PROPAGA: quien llama decide si eso frena algo.
 */
export async function abrirCasos(db: Pick<Prisma.TransactionClient, 'moneyAnomaly'>, rows: CasoNuevo[]): Promise<number> {
  if (rows.length === 0) return 0
  const { count } = await db.moneyAnomaly.createMany({
    data: rows.map(r => ({
      category: r.category,
      stripeEventId: r.key,
      venueId: r.venueId,
      amount: r.amount,
      expectedState: r.expectedState,
      observedState: r.observedState,
      reservationId: r.reservationId ?? null,
    })),
    skipDuplicates: true,
  })
  return count
}
