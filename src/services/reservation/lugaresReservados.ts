import type { Prisma } from '@prisma/client'
import { ConflictError } from '@/errors/AppError'
import { utcTs } from '@/utils/sqlDates'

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
 * @param vistos la `huella` del aviso que aceptó quien edita: vale para ESAS reservas en ESOS lugares; si alguna cambió mientras lo leía, se vuelve a preguntar.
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
  const ahora = new Date()
  await tx.$executeRaw`
    UPDATE "ClassSession" SET "updatedAt" = "updatedAt" WHERE id IN (
      SELECT id FROM "ClassSession"
      WHERE "venueId" = ${p.venueId} AND "productId" = ${p.productId} AND status = 'SCHEDULED' AND "endsAt" > ${utcTs(ahora)}
      ORDER BY id FOR UPDATE)`

  // La base cuenta todas y saca la huella; aquí sólo llegan los ids de las que se nombran.
  const [{ total, huella, primeras }] = await tx.$queryRaw<{ total: number; huella: string | null; primeras: string[] | null }[]>`
    SELECT count(*)::int AS total,
      md5(string_agg(r.id || ':' || array_to_string(r."spotIds", '+'), ',' ORDER BY r.id)) AS huella,
      (array_agg(r.id ORDER BY r."startsAt", r.id))[1:${EN_EL_AVISO}::int] AS primeras
    FROM "Reservation" r JOIN "ClassSession" s ON s.id = r."classSessionId"
    WHERE r."venueId" = ${p.venueId} AND r.status IN ('PENDING', 'CONFIRMED', 'CHECKED_IN') AND r."spotIds" && ${[...quitados.keys()]}::text[]
      AND s."venueId" = ${p.venueId} AND s."productId" = ${p.productId} AND s.status = 'SCHEDULED' AND s."endsAt" > ${utcTs(ahora)}`
  if (total === 0 || p.vistos === huella) return total

  const enElAviso = await tx.reservation.findMany({
    where: { id: { in: primeras ?? [] } },
    take: EN_EL_AVISO,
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
