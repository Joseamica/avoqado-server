import { Prisma } from '@prisma/client'
import { BadRequestError, ConflictError, NotFoundError } from '@/errors/AppError'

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
  notFoundMessage = 'Sesión de clase no encontrada',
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

/** Los lugares que el mapa del servicio ofrece hoy, con el nombre que se ve en cada uno (vacío = sin mapa). */
export function lugaresDelMapa(layoutConfig: unknown): Map<string, string> {
  const mapa = layoutConfig as {
    rows: number
    cols: number
    spots?: { id: string; label?: string; enabled: boolean; row: number; col: number }[]
  } | null
  // Fuera de la cuadrícula no se dibuja: nadie la puede elegir, así que no da cupo. Hoy el esquema ya no la deja entrar; un mapa de antes, sí.
  const seVe = (s: { row: number; col: number }) => !(s.row >= mapa!.rows || s.col >= mapa!.cols)
  return new Map((mapa?.spots ?? []).filter(s => s.enabled && seVe(s)).map(s => [s.id, s.label || s.id]))
}

/**
 * hz:02940462:D2: cuántas personas caben en línea o por un pase. Con mapa, nunca más que sus lugares: al quitarle una fila, las clases ya
 * programadas conservan su cupo escrito, y sin esto seguían ofreciendo lugares que ya no existen. Recepción sí decide con el cupo escrito.
 */
export function cupoConMapa(capacity: number, layoutConfig: unknown): number {
  const lugares = lugaresDelMapa(layoutConfig).size
  return lugares > 0 ? Math.min(capacity, lugares) : capacity
}

/** Un lugar por persona: el mismo dos veces es un 400. */
export function exigirLugaresDistintos(spotIds: string[]): void {
  if (new Set(spotIds).size !== spotIds.length) {
    throw new BadRequestError('Elegiste el mismo lugar dos veces: elige un lugar distinto por persona.', 'SPOT_REPEATED')
  }
}

type LugaresPedidos = { classSessionId: string; mapa: Map<string, string>; spotIds: string[]; menosLaReserva?: string }

/** De esos lugares, los que ya tiene otra reserva o el mapa ya no ofrece. Llamar bajo el candado de la clase. */
export async function lugaresNoDisponibles(tx: Prisma.TransactionClient, p: LugaresPedidos): Promise<string[]> {
  const reservas = await tx.reservation.findMany({
    where: {
      classSessionId: p.classSessionId,
      status: { in: ['PENDING', 'CONFIRMED', 'CHECKED_IN'] },
      spotIds: { hasSome: p.spotIds },
      ...(p.menosLaReserva ? { id: { not: p.menosLaReserva } } : {}),
    },
    select: { spotIds: true },
    take: p.spotIds.length, // cada lugar lo tiene a lo más una reserva
  })
  const ocupados = new Set(reservas.flatMap(r => r.spotIds))
  return [...new Set(p.spotIds.filter(id => !p.mapa.has(id) || ocupados.has(id)))]
}

/**
 * Los rechaza con 409 `SPOTS_TAKEN`. Un lugar que la dueña quitó con la pantalla abierta va igual que uno ocupado: la página de reservas ya
 * sabe regresar al mapa sin él.
 */
export async function exigirLugaresLibres(tx: Prisma.TransactionClient, p: LugaresPedidos): Promise<void> {
  const takenSpotIds = await lugaresNoDisponibles(tx, p)
  if (takenSpotIds.length === 0) return
  const nombres = takenSpotIds.flatMap(id => p.mapa.get(id) ?? [])
  const mensaje =
    nombres.length < takenSpotIds.length
      ? 'Un lugar que elegiste ya no está en el mapa: elige otro.'
      : nombres.length === 1
        ? `El lugar ${nombres[0]} ya está ocupado: elige otro.`
        : `Los lugares ${nombres.join(', ')} ya están ocupados: elige otros.`
  throw new ConflictError(mensaje, 'SPOTS_TAKEN', { takenSpotIds })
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
