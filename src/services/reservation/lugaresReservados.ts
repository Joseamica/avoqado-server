import { createHash } from 'crypto'
import type { Prisma } from '@prisma/client'
import { ConflictError } from '@/errors/AppError'

export const LUGARES_RESERVADOS = 'LUGARES_RESERVADOS'
/** Cuántas reservas se nombran en el aviso; `total` siempre dice las que son. */
const EN_EL_AVISO = 100

type Casilla = { id: string; label?: string; enabled?: boolean }
/** Las casillas que se pueden ocupar. Un mapa viejo sin `enabled` cuenta como prendida, igual que al enseñar el lugar (`labelsDe`). */
const prendidas = (mapa: unknown): Casilla[] => ((mapa as { spots?: Casilla[] } | null)?.spots ?? []).filter(c => c.enabled !== false)

/**
 * Un lugar ya reservado se respeta: quitarlo del mapa (apagarlo, quitar su fila o quitar el mapa) se frena y se dice de quién es, y quien
 * edita decide. Sin esto la reserva seguía viva apuntando a un lugar que ya no existe, y nadie se enteraba hasta que la persona llegaba
 * (hz:3558a552:D6). Sólo mira clases que no han terminado: lo pasado no cambia.
 *
 * @param vistos la `huella` del aviso que aceptó quien edita: vale para ESAS reservas; si alguna cambió mientras lo leía, se vuelve a preguntar.
 * @returns cuántas reservas se quedan sin lugar, para la bitácora.
 */
export async function revisarLugaresReservados(
  tx: Prisma.TransactionClient,
  p: { venueId: string; productId: string; antes: unknown; despues: unknown; vistos?: string },
): Promise<number> {
  const quedan = new Set(prendidas(p.despues).map(c => c.id))
  const quitados = new Map(
    prendidas(p.antes)
      .filter(c => !quedan.has(c.id))
      .map(c => [c.id, c.label || c.id]),
  )
  if (quitados.size === 0) return 0

  // Quien reserva toma el candado de su clase: aquí se espera a la que va a medias, y la que llegue después truena (40001), se repite sola
  // y ya lee el mapa nuevo. Mismo truco que `checkIn.service`: escribir la fila sin cambiarla. En orden, para no cruzarse con otra.
  await tx.$executeRaw`
    UPDATE "ClassSession" SET "updatedAt" = "updatedAt" WHERE id IN (
      SELECT id FROM "ClassSession"
      WHERE "venueId" = ${p.venueId} AND "productId" = ${p.productId} AND status = 'SCHEDULED' AND "endsAt" > ${new Date()}
      ORDER BY id FOR UPDATE)`

  // Sin tope a propósito: la huella tiene que llevarlas todas. Sólo ids, y no pasan de los lugares quitados por las clases programadas.
  const reservas = await tx.reservation.findMany({
    where: {
      venueId: p.venueId,
      status: { in: ['PENDING', 'CONFIRMED', 'CHECKED_IN'] },
      spotIds: { hasSome: [...quitados.keys()] },
      classSession: { venueId: p.venueId, productId: p.productId, status: 'SCHEDULED', endsAt: { gt: new Date() } },
    },
    orderBy: [{ startsAt: 'asc' }, { id: 'asc' }],
    select: { id: true },
  })
  const total = reservas.length
  const huella = createHash('sha256')
    .update(
      reservas
        .map(r => r.id)
        .sort()
        .join(),
    )
    .digest('hex')
  if (total === 0 || p.vistos === huella) return total

  const enElAviso = await tx.reservation.findMany({
    where: { id: { in: reservas.slice(0, EN_EL_AVISO).map(r => r.id) } },
    orderBy: [{ startsAt: 'asc' }, { id: 'asc' }],
    select: {
      id: true,
      startsAt: true,
      spotIds: true,
      guestName: true,
      customer: { select: { firstName: true, lastName: true } },
      classSession: { select: { assignedStaff: { select: { firstName: true, lastName: true } } } },
    },
  })
  const nombre = (x?: { firstName: string | null; lastName: string | null } | null) =>
    [x?.firstName, x?.lastName].filter(Boolean).join(' ').trim() || null
  throw new ConflictError(
    `${total === 1 ? 'Hay 1 reserva próxima' : `Hay ${total} reservas próximas`} en lugares que quitaste del mapa. Vuelve a ponerlos, o recarga la página para ver de quién son.`,
    LUGARES_RESERVADOS,
    {
      total,
      huella,
      reservas: enElAviso.map(r => ({
        id: r.id,
        nombre: nombre(r.customer) ?? (r.guestName?.trim() || null),
        lugares: r.spotIds.flatMap(id => quitados.get(id) ?? []),
        startsAt: r.startsAt.toISOString(),
        // Dos clases del mismo servicio pueden ir a la misma hora: la instructora dice cuál.
        instructora: nombre(r.classSession?.assignedStaff),
      })),
    },
  )
}
