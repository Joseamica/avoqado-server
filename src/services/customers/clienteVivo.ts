import { BadRequestError, ConflictError } from '@/errors/AppError'
import type { TxConReintento } from '@/utils/serializableRetry'

/**
 * Antes de ligar una reserva, una clase o la lista de espera a una ficha: que sea de este negocio y que siga viva. Una pantalla
 * que se quedó con la clienta elegida mientras el dueño la eliminaba recibe «Este cliente fue eliminado.» (hz:575c6f3a:D1).
 *
 * Dentro de la transacción que escribe, `FOR SHARE` la ordena contra la baja (que toma la fila `FOR NO KEY UPDATE`): o la reserva
 * entra primero y el freno de la baja la ve, o la baja entra primero y aquí se lee `active = false` (Codex código r2 #1).
 */
export async function exigirClienteVivo(db: TxConReintento, venueId: string, customerId: string): Promise<void> {
  const [ficha] = await db.$queryRaw<Array<{ active: boolean; juntadaConId?: string | null }>>`
    SELECT "active", "juntadaConId" FROM "Customer" WHERE "id" = ${customerId} AND "venueId" = ${venueId} FOR SHARE`
  if (!ficha) throw new BadRequestError('El cliente no pertenece a este negocio')
  // hz:95925cb6:D13: una ficha juntada sigue viva en la que quedó (la base guarda ahí lo que llega con su id); sólo cuenta como
  // eliminada si la que quedó se eliminó después. Las juntas son de un nivel.
  const viva = ficha.juntadaConId
    ? (
        await db.$queryRaw<Array<{ active: boolean }>>`
          SELECT "active" FROM "Customer" WHERE "id" = ${ficha.juntadaConId} AND "venueId" = ${venueId} FOR SHARE`
      )?.[0]?.active === true
    : ficha.active !== false
  if (!viva) throw new ConflictError('Este cliente fue eliminado.', 'CUSTOMER_DELETED')
}
