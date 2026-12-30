import type { Prisma } from '@prisma/client'
import { ConflictError } from '@/errors/AppError'

export const LUGARES_RESERVADOS = 'LUGARES_RESERVADOS'
/** Cuántas reservas se nombran en el aviso; `total` siempre dice las que son. */
const EN_EL_AVISO = 20

type Casilla = { id: string; label?: string; enabled?: boolean }
/** Las casillas que se pueden ocupar. Un mapa viejo sin `enabled` cuenta como prendida, igual que al enseñar el lugar (`labelsDe`). */
const prendidas = (mapa: unknown): Casilla[] => ((mapa as { spots?: Casilla[] } | null)?.spots ?? []).filter(c => c.enabled !== false)

/**
 * Un lugar ya reservado se respeta: quitarlo del mapa (apagarlo, quitar su fila o quitar el mapa) se frena y se dice de quién es, y quien
 * edita decide. Sin esto la reserva seguía viva apuntando a un lugar que ya no existe, y nadie se enteraba hasta que la persona llegaba
 * (hz:3558a552:D6). Sólo mira clases que no han terminado: lo pasado no cambia.
 *
 * ponytail: una reserva que entra en el mismo segundo del guardado no se ve aquí; cerrarlo pide que reservar tome el candado del producto.
 *
 * @param aceptadas cuántas reservas vio quien edita al decir «Guardar de todas formas»: si entró otra mientras lo leía, se vuelve a preguntar.
 * @returns cuántas reservas se quedan sin lugar, para la bitácora.
 */
export async function revisarLugaresReservados(
  tx: Prisma.TransactionClient,
  p: { venueId: string; productId: string; antes: unknown; despues: unknown; aceptadas: number },
): Promise<number> {
  const quedan = new Set(prendidas(p.despues).map(c => c.id))
  const quitados = new Map(
    prendidas(p.antes)
      .filter(c => !quedan.has(c.id))
      .map(c => [c.id, c.label || c.id]),
  )
  if (quitados.size === 0) return 0

  const where = {
    venueId: p.venueId,
    status: { in: ['PENDING', 'CONFIRMED', 'CHECKED_IN'] },
    spotIds: { hasSome: [...quitados.keys()] },
    classSession: { venueId: p.venueId, productId: p.productId, status: 'SCHEDULED', endsAt: { gt: new Date() } },
  } satisfies Prisma.ReservationWhereInput
  const total = await tx.reservation.count({ where })
  if (total <= p.aceptadas) return total

  const reservas = await tx.reservation.findMany({
    where,
    orderBy: [{ startsAt: 'asc' }, { id: 'asc' }],
    take: EN_EL_AVISO,
    select: {
      id: true,
      startsAt: true,
      spotIds: true,
      guestName: true,
      customer: { select: { firstName: true, lastName: true } },
    },
  })
  throw new ConflictError(
    `${total === 1 ? 'Hay 1 reserva próxima' : `Hay ${total} reservas próximas`} en lugares que quitaste del mapa. Vuelve a ponerlos, o recarga la página para ver de quién son.`,
    LUGARES_RESERVADOS,
    {
      total,
      reservas: reservas.map(r => ({
        id: r.id,
        nombre: [r.customer?.firstName, r.customer?.lastName].filter(Boolean).join(' ').trim() || r.guestName?.trim() || null,
        lugares: r.spotIds.flatMap(id => quitados.get(id) ?? []),
        startsAt: r.startsAt.toISOString(),
      })),
    },
  )
}
