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
 * Entró dinero de una venta que ya se había liberado («Cobro tardío sobre una venta ya liberada» en el SUPERADMIN). Dos fuentes: la venta
 * POS → TPV dada por «no cobrada» (`casosDelVigilante.ts`) y la venta de vales cancelada (vales v7). El mismo cobro puede ser las dos
 * cosas: si vino de una solicitud, las dos usan la llave de la solicitud y la base deja un solo caso.
 */
export const CATEGORIA_APROBADO_TARDIO = 'CARD_APPROVED_LATE'
export const llaveDeCobroTrasLiberar = (solicitud: string) => `cobro-tras-liberar:${solicitud}`

/** Se juntaron dos cuentas sólo porque el importe cobrado coincide con la de antes de separarlas (`juntarLoQueNoVio.ts`): uno por separación. */
export const CATEGORIA_UNION_POR_IMPORTE = 'SPLIT_MERGED_BY_AMOUNT'

/** Blumon cobró y en Avoqado no hay pago que lo explique: un caso por aviso (`ProviderEventLog`). Lo abren el vigilante y el motor propio, y
 *  lo lee el veto del cobro remoto (`avisoDelMotorSql.ts`): cerrado «Devuelto», ese aprobado ya no aparta la cuenta. */
export const CATEGORIA_BLUMON_HUERFANO = 'BLUMON_CHARGE_WITHOUT_PAYMENT'
export const llaveDeBlumonHuerfano = (eventLogId: string) => `blumon-huerfano:${eventLogId}`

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
