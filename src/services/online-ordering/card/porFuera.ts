// src/services/online-ordering/card/porFuera.ts
/**
 * Cuánto se reembolsó de un cobro de Stripe por fuera de Avoqado (directo en el Stripe del negocio) y cuánto de eso falta anotar. Todo en
 * centavos y sin tocar la base: lo usan el reembolso a la tarjeta y los avisos de cada hora, para que contesten lo mismo.
 */
import type { OnlineOrderCardRefundStatus, PaymentMethod } from '@prisma/client'
import type { ChargeRefunds, RefundState } from '@/services/payments/providers/provider.interface'

const DEVOLUCION_VIVA_EN_STRIPE = new Set<RefundState['status']>(['PENDING', 'SUCCEEDED'])

const filaNombrada = (r: ChargeRefunds['refunds'][number]) =>
  r.metadata?.type === 'online_order_refund' ? r.metadata.cardRefundId : undefined

/**
 * ¿Esta devolución de Stripe es de una de nuestras filas? `nuestras`: id de cada fila de este cobro → su `stripeRefundId` (null si aún no
 * lo sabemos). Es nuestra si su metadata nombra una fila Y es la que esa fila guardó (D668, Codex r1 #2: otra devolución con la metadata
 * copiada de la fallida es de fuera). Una fila sin id todavía es dueña de UNA sola: si dos devoluciones distintas la nombran, ninguna
 * cuenta como nuestra (Codex r2 #2; nuestros re-envíos usan la misma clave, así que Stripe nunca nos da dos).
 */
export function cualesSonNuestras(refunds: ChargeRefunds['refunds'], nuestras: ReadonlyMap<string, string | null>) {
  const reclamos = new Map<string, Set<string>>()
  for (const r of refunds) {
    const id = filaNombrada(r)
    if (id !== undefined) reclamos.set(id, (reclamos.get(id) ?? new Set()).add(r.refundId))
  }
  return (r: ChargeRefunds['refunds'][number]): boolean => {
    const id = filaNombrada(r)
    const guardada = id === undefined ? undefined : nuestras.get(id)
    return guardada === r.refundId || (guardada === null && reclamos.get(id!)!.size === 1)
  }
}

/**
 * D661 (Task 6, Ruling 28): cuánto devolvió Stripe de este cargo por fuera de Avoqado (directo en Stripe), en centavos: sus
 * devoluciones vivas (hechas o pendientes) que no son de las filas de ESTE cargo, más lo que `amount_refunded` traiga por encima de
 * TODAS las listadas (la lista viene completa). D668: «todas», también las fallidas y canceladas: Stripe no documenta si
 * `amount_refunded` descuenta una devolución que falló, y si la siguiera sumando cada devolución revertida se leería «por fuera».
 */
export function devueltoPorFueraCents(estado: ChargeRefunds, nuestras: ReadonlyMap<string, string | null>): number {
  const esNuestra = cualesSonNuestras(estado.refunds, nuestras)
  let ajenasVivas = 0
  let listadas = 0
  for (const r of estado.refunds) {
    listadas += r.amountCents
    if (DEVOLUCION_VIVA_EN_STRIPE.has(r.status) && !esNuestra(r)) ajenasVivas += r.amountCents
  }
  return ajenasVivas + Math.max(0, estado.amountRefundedCents - listadas)
}

/** D661 (Task 6, Ruling 28): ¿alguien devolvió este cargo por fuera de Avoqado (directo en Stripe)? */
export function hayDevolucionPorFuera(estado: ChargeRefunds, nuestras: ReadonlyMap<string, string | null>): boolean {
  return devueltoPorFueraCents(estado, nuestras) > 0
}

/** hz:866db0a4:D5: un reembolso a la tarjeta del cobro de una liga, con lo que hace falta para estas cuentas. */
export interface FilaDeLiga {
  id: string
  amountCents: number
  status: OnlineOrderCardRefundStatus
  stripeRefundId: string | null
  reversal: { resolvedMethod: PaymentMethod | null } | null
}
export const FILA_DE_LIGA_SELECT = {
  id: true,
  amountCents: true,
  status: true,
  stripeRefundId: true,
  reversal: { select: { resolvedMethod: true } },
} as const

export const suma = <F extends FilaDeLiga>(filas: readonly F[], cuales: (f: F) => boolean) =>
  filas.reduce((total, f) => (cuales(f) ? total + f.amountCents : total), 0)
const conRenglon = (f: FilaDeLiga) => f.status === 'RECORDED' || f.status === 'REVERSED' || f.status === 'RESOLVED'
/** Rebotó y el negocio lo repitió directo en su Stripe: el renglón que ya existe es el de ése. */
const repetidoEnStripe = (f: FilaDeLiga) => f.status === 'RESOLVED' && f.reversal?.resolvedMethod === 'CREDIT_CARD'

/**
 * hz:866db0a4:D5 (punto 8): LA cuenta de lo reembolsado por fuera de una liga. `declaradoCents` es todo lo anotado como reembolsado del
 * cobro; quitando lo nuestro queda lo que alguien anotó a mano, que ya explica esa parte de lo de fuera.
 * - `libreCents`: lo de fuera que ningún renglón explica (con esto se cierra un rebote como «Ya lo hice en mi Stripe»).
 * - `sinAnotarCents`: lo que falta anotar. Un rebote nuestro sin resolver ya tiene su renglón: cubre lo de fuera hasta su importe, para
 *   que repetirlo directo en Stripe no se anote dos veces.
 */
export function porFueraDeUnaLiga(i: { porFueraCents: number; declaradoCents: number; filas: readonly FilaDeLiga[] }) {
  const aManoCents = Math.max(0, i.declaradoCents - suma(i.filas, conRenglon))
  const libreCents = Math.max(0, i.porFueraCents - aManoCents - suma(i.filas, repetidoEnStripe))
  return { libreCents, sinAnotarCents: Math.max(0, libreCents - suma(i.filas, f => f.status === 'REVERSED')) }
}
