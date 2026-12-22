// Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
import { Prisma } from '@prisma/client'
import { aCentavos, porcentajeEnCentavos, type RepartoDescuento } from './repartoDescuento'

/** Un renglón cobra su parte de un cargo separado si no está en cortesía (la única definición: recálculos, separar y su cuadre). */
export const cobraElCargo = (renglon: { isCortesia?: boolean | null }) => !renglon.isCortesia
/** La misma regla, como filtro de Prisma. */
export const RENGLON_QUE_COBRA_EL_CARGO = { isCortesia: false } as const

/**
 * Lo que cada renglón que cobra pone como base de un cargo por servicio, en centavos: su total menos lo que le dio cada fila de descuento,
 * también las que duplican su descuento propio. La única definición (recálculos y separar), en el orden de `renglones`.
 */
export function baseDelCargo(
  renglones: Array<{ id: string; total: unknown; isCortesia?: boolean | null }>,
  repartos: Iterable<RepartoDescuento | null | undefined>,
): Record<string, number> {
  const quita = new Map<string, number>()
  for (const r of repartos) for (const [id, c] of Object.entries(r?.renglones ?? {})) quita.set(id, (quita.get(id) ?? 0) + c)
  return Object.fromEntries(
    renglones.filter(cobraElCargo).map(x => [x.id, Math.max(0, aCentavos(x.total) - (quita.get(x.id) ?? 0))] as const),
  )
}

/**
 * El importe de un cargo partido: los centavos guardados de los renglones que hoy cobran más, si es un %, el % de los que llegaron después
 * de separar (los que no tienen centavos guardados), con un solo redondeo. Un monto fijo no crece.
 */
export function centavosDelCargoPartido(
  cargo: { type: unknown; value: unknown; renglones: Record<string, unknown> },
  base: Record<string, number>,
): number {
  let guardado = 0
  let agregado = 0
  for (const [id, cents] of Object.entries(base)) {
    const suyo = cargo.renglones[id]
    if (suyo === undefined) agregado += cents
    else if (typeof suyo === 'number' && Number.isInteger(suyo) && suyo > 0) guardado += suyo
  }
  return guardado + (cargo.type === 'PERCENTAGE' ? porcentajeEnCentavos(agregado, cargo.value) : 0)
}

/**
 * El importe de un cargo por servicio que ya guarda sus centavos por renglón (`centavosDelCargoPartido`). Si cambió, se escribe en la fila,
 * para que quien lee `amount` (el IVA del cargo en la factura, las comisiones) vea lo mismo que el total. Un cargo sin renglones (los de
 * siempre) no se toca: se devuelve su importe. `renglones` no se reescribe aquí: es el techo de cada renglón. Los centavos de un renglón
 * nunca pasan a otro; los de uno en cortesía se quedan guardados y vuelven si le quitan la cortesía; uno anulado o movido ya no está en la
 * cuenta, así que no cobra (y al separar otra vez, sólo viaja lo de los renglones de cada cuenta). `base`: `baseDelCargo` de TODA la cuenta.
 * Corre en la transacción y bajo el candado de la cuenta de quien llama.
 */
export async function guardarCargoPorRenglonesEnTx(
  tx: Pick<Prisma.TransactionClient, 'orderServiceCharge'>,
  cargo: { id: string; type: string; value: unknown; amount: Prisma.Decimal | number | string; renglones: unknown },
  base: Record<string, number>,
): Promise<Prisma.Decimal> {
  const actual = new Prisma.Decimal(cargo.amount)
  const renglones = cargo.renglones
  if (renglones == null || typeof renglones !== 'object' || Array.isArray(renglones)) return actual
  const nuevo = new Prisma.Decimal(centavosDelCargoPartido({ ...cargo, renglones: renglones as Record<string, unknown> }, base)).div(100)
  if (!nuevo.equals(actual)) await tx.orderServiceCharge.update({ where: { id: cargo.id }, data: { amount: nuevo } })
  return nuevo
}
