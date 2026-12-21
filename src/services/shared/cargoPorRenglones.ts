// Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
import { Prisma } from '@prisma/client'

/**
 * El importe de un cargo por servicio que ya guarda sus centavos por renglón (una parte de un cargo separado): la suma de sus renglones
 * VIVOS, los que siguen en la cuenta sin anular ni en cortesía. Si cambió, se escribe en la fila, para que quien lee `amount` (el IVA del
 * cargo en la factura, las comisiones) vea lo mismo que el total. Un cargo sin renglones (los de siempre) no se toca: se devuelve su
 * importe. `renglones` no se reescribe aquí: es el techo de cada renglón. Los centavos de un renglón nunca pasan a otro; los de uno en
 * cortesía se quedan guardados y vuelven si le quitan la cortesía; uno anulado o movido ya no está en la cuenta, así que no cobra (y al
 * separar otra vez, sólo viaja lo de los renglones de cada cuenta). Corre en la transacción y bajo el candado de la cuenta de quien llama.
 */
/** Un renglón cobra su parte de un cargo separado si no está en cortesía (la única definición: recálculos, separar y su cuadre). */
export const cobraElCargo = (renglon: { isCortesia?: boolean | null }) => !renglon.isCortesia
/** La misma regla, como filtro de Prisma. */
export const RENGLON_QUE_COBRA_EL_CARGO = { isCortesia: false } as const

export async function guardarCargoPorRenglonesEnTx(
  tx: Pick<Prisma.TransactionClient, 'orderServiceCharge'>,
  cargo: { id: string; amount: Prisma.Decimal | number | string; renglones: unknown },
  renglonesVivos: ReadonlySet<string>,
): Promise<Prisma.Decimal> {
  const actual = new Prisma.Decimal(cargo.amount)
  const renglones = cargo.renglones
  if (renglones == null || typeof renglones !== 'object' || Array.isArray(renglones)) return actual
  const cents = Object.entries(renglones as Record<string, unknown>).reduce(
    (s, [id, c]) => (renglonesVivos.has(id) && typeof c === 'number' && Number.isInteger(c) && c > 0 ? s + c : s),
    0,
  )
  const nuevo = new Prisma.Decimal(cents).div(100)
  if (!nuevo.equals(actual)) await tx.orderServiceCharge.update({ where: { id: cargo.id }, data: { amount: nuevo } })
  return nuevo
}
