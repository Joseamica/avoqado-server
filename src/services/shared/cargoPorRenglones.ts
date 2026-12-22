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
 * ¿El cargo se quita solo cuando bajan los comensales? El automático de una cuenta que ya se separó, no (repartir 6 en 3 y 3 se lo quitaría a
 * las dos): lo quita una persona. Es lo que las apps leen como `isAutomatic` (con `true` esconden «Quitar»); en la base sigue en `true`.
 */
export const seRetiraSolo = (cargo: { isAutomatic: boolean; aplicacionId: string | null }): boolean =>
  cargo.isAutomatic && !cargo.aplicacionId

/**
 * ¿Los centavos guardados de un renglón siguen siendo lo suyo? Un monto fijo, siempre. Un %, mientras sean el % de lo que el renglón vale
 * HOY: si después de separar le pusieron o le quitaron un descuento, su servicio se calcula otra vez, como en una cuenta sin separar. El
 * margen es el del reparto: a cada renglón le toca a menos de 1¢ de su parte del total, y el total queda a ½¢ del % exacto. Un 0 guardado
 * es a propósito (lo que una cuenta ya tenía cuando le juntaron otra, `fundirPartesEnTx`): ese renglón no lo lleva.
 */
export const sigueSiendoLoSuyo = (cargo: { type: unknown; value: unknown }, guardado: number, base: number): boolean =>
  cargo.type !== 'PERCENTAGE' || guardado === 0 || (base > 0 && Math.abs(guardado - (base * Number(cargo.value)) / 100) <= 1.5)

/**
 * El importe de un cargo partido: los centavos guardados de los renglones que hoy cobran más, si es un %, el % de los demás (los que
 * llegaron después de separar y los que ya no valen lo mismo, `sigueSiendoLoSuyo`), con un solo redondeo. Un monto fijo no crece.
 */
export function centavosDelCargoPartido(
  cargo: { type: unknown; value: unknown; renglones: Record<string, unknown> },
  base: Record<string, number>,
): number {
  let guardado = 0
  let agregado = 0
  for (const [id, cents] of Object.entries(base)) {
    const suyo = cargo.renglones[id]
    const seLee = typeof suyo === 'number' && Number.isInteger(suyo) && suyo > 0
    if (suyo === undefined || (seLee && !sigueSiendoLoSuyo(cargo, suyo, cents))) agregado += cents
    else if (seLee) guardado += suyo
  }
  return guardado + (cargo.type === 'PERCENTAGE' ? porcentajeEnCentavos(agregado, cargo.value) : 0)
}

/**
 * El importe de un cargo por servicio que ya guarda sus centavos por renglón (`centavosDelCargoPartido`). Si cambió, se escribe en la fila,
 * para que quien lee `amount` (el IVA del cargo en la factura, las comisiones) vea lo mismo que el total. Un cargo sin renglones (los de
 * siempre) no se toca: se devuelve su importe. `renglones` no se reescribe aquí: si le quitan el descuento que había cambiado un renglón,
 * sus centavos guardados vuelven a valer, exactos. Los de un renglón nunca pasan a otro; los de uno en cortesía se quedan guardados y
 * vuelven si le quitan la cortesía; uno anulado o movido ya no está en la cuenta, así que no cobra (y al separar otra vez, sólo viaja lo de
 * los renglones de cada cuenta). `base`: `baseDelCargo` de TODA la cuenta. Corre en la transacción y bajo el candado de la cuenta de quien
 * llama.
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
