import { Prisma } from '@prisma/client'
import { NotFoundError } from '@/errors/AppError'

/**
 * Primitivas de reserva de clase compartidas por el widget público, el dashboard y el conector de pases.
 * El candado FOR UPDATE de la sesión + SERIALIZABLE es lo que impide vender el mismo lugar dos veces
 * (no se puede FOR UPDATE con agregados en Postgres; por eso la suma va aparte, bajo el candado).
 */
export type LockedClassSession = {
  id: string
  productId: string
  startsAt: Date
  endsAt: Date
  duration: number
  capacity: number
  status: string
  assignedStaffId: string | null
}

/**
 * Bloquea la fila de la sesión (FOR UPDATE) y verifica que sea del venue. No valida el estado:
 * cada llamador conserva su propio mensaje. `notFoundMessage` permite conservar el 404 de cada llamador.
 */
export async function lockClassSession(
  tx: Prisma.TransactionClient,
  venueId: string,
  classSessionId: string,
  notFoundMessage = 'Sesion de clase no encontrada',
): Promise<LockedClassSession> {
  const rows = await tx.$queryRaw<LockedClassSession[]>`
    SELECT id, "productId", "startsAt", "endsAt", duration, capacity, status, "assignedStaffId"
    FROM "ClassSession"
    WHERE id = ${classSessionId}
      AND "venueId" = ${venueId}
    FOR UPDATE
  `
  if (rows.length === 0) throw new NotFoundError(notFoundMessage)
  return rows[0]
}

/** Lugares ocupados por reservas activas (PENDING, CONFIRMED, CHECKED_IN). Llamar bajo el candado de la sesión. */
export async function sumOccupiedSeats(tx: Prisma.TransactionClient, classSessionId: string): Promise<number> {
  const r = await tx.$queryRaw<{ total: bigint }[]>`
    SELECT COALESCE(SUM("partySize"), 0) AS total
    FROM "Reservation"
    WHERE "classSessionId" = ${classSessionId}
      AND status IN ('PENDING', 'CONFIRMED', 'CHECKED_IN')
  `
  return Number(r[0]?.total ?? 0)
}

/** Lugares ocupados por reservas activas que vinieron de un pase (ligadas a un AggregatorBooking). */
export async function sumPassSeats(tx: Prisma.TransactionClient, classSessionId: string): Promise<number> {
  const r = await tx.$queryRaw<{ total: bigint }[]>`
    SELECT COALESCE(SUM(r."partySize"), 0) AS total
    FROM "Reservation" r
    JOIN "AggregatorBooking" b ON b."reservationId" = r.id
    WHERE r."classSessionId" = ${classSessionId}
      AND r.status IN ('PENDING', 'CONFIRMED', 'CHECKED_IN')
  `
  return Number(r[0]?.total ?? 0)
}

/**
 * hz:ea4f509b:D2 (Codex r9 #4–#6, como Stripe): la huella de lo que se pidió con la llave de un cambio de clase, normalizada: la reserva
 * que se vio, la clase, la hora que se vio (si se mandó) y los lugares en orden. La misma llave con otra huella es otro pedido.
 */
export function huellaDelCambio(p: { reservationId: string; classSessionId: string; startsAt?: Date | null; spotIds?: string[] | null }) {
  return JSON.stringify([p.reservationId, p.classSessionId, p.startsAt ? p.startsAt.toISOString() : null, [...(p.spotIds ?? [])].sort()])
}

/** La hora que se vio, guardada en la huella (el MCP la necesita para repetir un sí ya guardado tal como se pidió). */
export function horaDeLaHuella(huella: string | null): Date | null {
  const hora = huella ? (JSON.parse(huella) as unknown[])[2] : null
  return typeof hora === 'string' ? new Date(hora) : null
}
