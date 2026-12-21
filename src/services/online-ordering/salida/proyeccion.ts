import { Prisma } from '@prisma/client'
import type { HorarioSemanal } from '@/services/delivery-channels/core/deliveryHours.service'
import { FOLIO_TIMEOUT_MINUTES, SALIDA_MARGEN_DESPUES_MIN } from '../constants'
import { ventanaDeSalida } from './ventanaDeSalida'

/** Los plazos de un pedido de salida con su clase de HOY. `cierre`: cuándo cierra la barra ese día; `pagarAntesDe`: hasta cuándo lo cobra la caja. */
export interface PlazosDeSalida {
  salida: Date
  clase: string
  cierre: Date
  pagarAntesDe: Date
}

/**
 * Shake al salir (hz:a5bfc2b4:D1): lo ÚNICO que se enseña como plazo de lo apuntado (`valeHasta` guarda sólo un techo). UNA lectura para
 * toda la página, de uno o de varios negocios, que sigue los cambios de clase de cada reserva dentro del suyo. Sólo lee. Lo que no está en
 * el mapa ya no tiene plazo: su clase no sigue en pie (`claseEnPie`) o la barra no alcanza a esa hora (`ventanaDeSalida`).
 * Sin llegar (`llegoAt` nulo) se paga hasta el cierre; ya como folio, 30 min después de llegar o de la salida, lo que sea más tarde.
 */
export async function plazosDeSalida(
  db: Prisma.TransactionClient,
  filas: Array<{ id: string; venueId: string; salidaDeReservaId: string | null; llegoAt?: Date | null }>,
): Promise<Map<string, PlazosDeSalida>> {
  const deSalida = filas.filter(f => f.salidaDeReservaId)
  if (deSalida.length === 0) return new Map()
  const leidas = await db.$queryRaw<
    Array<{
      id: string
      clase: string
      empieza: Date
      salida: Date
      timezone: string | null
      hours: HorarioSemanal | null
      prepMinutes: number
    }>
  >(Prisma.sql`
    WITH RECURSIVE cadena AS (
      SELECT f.id, r."venueId", r."changedToReservationId", r.status, r."classSessionId"
      FROM unnest(${deSalida.map(f => f.id)}::text[], ${deSalida.map(f => f.venueId)}::text[],
        ${deSalida.map(f => f.salidaDeReservaId)}::text[]) AS f(id, "venueId", "reservaId")
      JOIN "Reservation" r ON r.id = f."reservaId" AND r."venueId" = f."venueId"
      UNION
      SELECT c.id, r."venueId", r."changedToReservationId", r.status, r."classSessionId"
      FROM cadena c JOIN "Reservation" r ON r.id = c."changedToReservationId" AND r."venueId" = c."venueId"
    )
    SELECT c.id, p.name AS clase, s."startsAt" AS empieza, s."endsAt" AS salida, v.timezone, o.hours, o."defaultPrepMinutes" AS "prepMinutes"
    FROM cadena c
    JOIN "ClassSession" s ON s.id = c."classSessionId" AND s."venueId" = c."venueId"
    JOIN "Product" p ON p.id = s."productId"
    JOIN "Venue" v ON v.id = c."venueId"
    JOIN "OnlineOrderingSettings" o ON o."venueId" = c."venueId"
    WHERE c."changedToReservationId" IS NULL AND c.status <> 'CANCELLED' AND s.status = 'SCHEDULED'`)

  const llegadas = new Map(deSalida.map(f => [f.id, f.llegoAt]))
  const plazos = new Map<string, PlazosDeSalida>()
  for (const { id, clase, empieza, salida, timezone, hours, prepMinutes } of leidas) {
    const ventana = ventanaDeSalida({ hours, timezone: timezone || 'America/Mexico_City', empieza, salida, prepMinutes })
    if (!ventana) continue
    const llegoAt = llegadas.get(id)
    const pagarAntesDe = llegoAt
      ? new Date(Math.max(llegoAt.getTime() + FOLIO_TIMEOUT_MINUTES * 60_000, salida.getTime() + SALIDA_MARGEN_DESPUES_MIN * 60_000))
      : ventana.cierre
    plazos.set(id, { salida, clase, cierre: ventana.cierre, pagarAntesDe })
  }
  return plazos
}
