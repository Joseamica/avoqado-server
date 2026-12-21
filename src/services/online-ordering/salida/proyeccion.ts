import { Prisma } from '@prisma/client'
import type { HorarioSemanal } from '@/services/delivery-channels/core/deliveryHours.service'
import { guardadoVivo } from '../alLlegar/vivo'
import { FOLIO_TIMEOUT_MINUTES, SALIDA_MARGEN_DESPUES_MIN } from '../constants'
import { ventanaDeSalida } from './ventanaDeSalida'

/** Los plazos de un pedido de salida con su clase de HOY. `cierre`: cuándo cierra la barra ese día; `pagarAntesDe`: hasta cuándo lo cobra la caja. */
export interface PlazosDeSalida {
  salida: Date
  clase: string
  cierre: Date
  pagarAntesDe: Date
}

/** La salida de HOY como viaja a la caja y al seguimiento; `hora` en ISO. */
export interface SalidaALaVista {
  hora: string
  clase: string
}
export const salidaALaVista = (hoy: PlazosDeSalida): SalidaALaVista => ({ hora: hoy.salida.toISOString(), clase: hoy.clase })

interface FilaDeSalida {
  id: string
  venueId: string
  salidaDeReservaId: string | null
}

/** `cadena`: la reserva de cada fila y las que siguieron al cambiar de clase, dentro de su negocio. La de HOY no apunta a otra. */
const cadenaDeReservas = (filas: FilaDeSalida[]) => Prisma.sql`
    WITH RECURSIVE cadena AS (
      SELECT f.id, r."venueId", r."changedToReservationId", r.status, r."classSessionId"
      FROM unnest(${filas.map(f => f.id)}::text[], ${filas.map(f => f.venueId)}::text[],
        ${filas.map(f => f.salidaDeReservaId)}::text[]) AS f(id, "venueId", "reservaId")
      JOIN "Reservation" r ON r.id = f."reservaId" AND r."venueId" = f."venueId"
      UNION
      SELECT c.id, r."venueId", r."changedToReservationId", r.status, r."classSessionId"
      FROM cadena c JOIN "Reservation" r ON r.id = c."changedToReservationId" AND r."venueId" = c."venueId"
    )`
/** `claseEnPie`, en SQL: la reserva de hoy sin cancelar y su clase programada. */
const EN_PIE = Prisma.sql`c."changedToReservationId" IS NULL AND c.status <> 'CANCELLED' AND s.status = 'SCHEDULED'`

/** De esas filas, las que ya no tienen clase en pie. Una movida a una hora sin barra NO sale: su clase sigue. UNA lectura. */
export async function sinClaseEnPie(db: Prisma.TransactionClient, filas: FilaDeSalida[]): Promise<Set<string>> {
  const enPie = filas.length
    ? await db.$queryRaw<Array<{ id: string }>>(Prisma.sql`${cadenaDeReservas(filas)}
    SELECT c.id FROM cadena c JOIN "ClassSession" s ON s.id = c."classSessionId" AND s."venueId" = c."venueId" WHERE ${EN_PIE}`)
    : []
  const vivas = new Set(enPie.map(f => f.id))
  return new Set(filas.map(f => f.id).filter(id => !vivas.has(id)))
}

/**
 * Shake al salir (hz:a5bfc2b4:D1): lo ÚNICO que se enseña como plazo de lo apuntado (`valeHasta` guarda sólo un techo). UNA lectura para
 * toda la página, de uno o de varios negocios, que sigue los cambios de clase de cada reserva dentro del suyo. Sólo lee. Lo que no está en
 * el mapa ya no tiene plazo: su clase no sigue en pie (`claseEnPie`) o la barra no alcanza a esa hora (`ventanaDeSalida`).
 * Sin llegar (`llegoAt` nulo) se paga hasta el cierre; ya como folio, 30 min después de llegar o de la salida, lo que sea más tarde.
 */
export async function plazosDeSalida(
  db: Prisma.TransactionClient,
  filas: Array<FilaDeSalida & { llegoAt?: Date | null }>,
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
  >(Prisma.sql`${cadenaDeReservas(deSalida)}
    SELECT c.id, p.name AS clase, s."startsAt" AS empieza, s."endsAt" AS salida, v.timezone, o.hours, o."defaultPrepMinutes" AS "prepMinutes"
    FROM cadena c
    JOIN "ClassSession" s ON s.id = c."classSessionId" AND s."venueId" = c."venueId"
    JOIN "Product" p ON p.id = s."productId"
    JOIN "Venue" v ON v.id = c."venueId"
    JOIN "OnlineOrderingSettings" o ON o."venueId" = c."venueId"
    WHERE ${EN_PIE}`)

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

/** El plazo de un folio: el de su clase de hoy (leído con esa misma llegada) o, sin clase en pie o sin barra, el de cualquiera: 30 min. */
export const pagarFolioAntesDe = (hoy: PlazosDeSalida | undefined, llegoAt: Date): Date =>
  hoy?.pagarAntesDe ?? new Date(llegoAt.getTime() + FOLIO_TIMEOUT_MINUTES * 60_000)

/**
 * El plazo de HOY de cada folio de salida, contado siempre desde que ella llegó (`llegoAt` de su guardado), nunca desde «ahora». La lista
 * de la caja y `ajustarSalidas` lo leen de aquí. Dos lecturas por página; sin folios de salida, ninguna.
 */
export async function plazosDeFolios(
  db: Prisma.TransactionClient,
  folios: Array<FilaDeSalida & { orderId: string; createdAt: Date }>,
): Promise<Map<string, { pagarAntesDe: Date; hoy: PlazosDeSalida | undefined }>> {
  const deSalida = folios.filter(f => f.salidaDeReservaId)
  if (deSalida.length === 0) return new Map()
  const guardados = await db.onlineOrderGuardado.findMany({
    where: { venueId: { in: [...new Set(deSalida.map(f => f.venueId))] }, orderId: { in: deSalida.map(f => f.orderId) } },
    select: { orderId: true, llegoAt: true },
    take: deSalida.length,
  })
  const llegadas = new Map(guardados.map(g => [g.orderId, g.llegoAt]))
  const filas = deSalida.map(f => ({ ...f, llegoAt: llegadas.get(f.orderId) ?? f.createdAt }))
  const plazos = await plazosDeSalida(db, filas)
  return new Map(filas.map(f => [f.id, { pagarAntesDe: pagarFolioAntesDe(plazos.get(f.id), f.llegoAt), hoy: plazos.get(f.id) }]))
}

/**
 * Hasta cuándo se enseña que vale lo apuntado: el cierre de hoy mientras sigue vivo; ya cerrado, vencido o sin clase, nunca después de
 * ahora. Jamás el techo de 72 h de la columna.
 */
export const valeHastaDeHoy = (g: Parameters<typeof guardadoVivo>[0], hoy: PlazosDeSalida | undefined, now: Date): Date =>
  hoy && guardadoVivo(g, now) ? hoy.cierre : new Date(Math.min(g.valeHasta.getTime(), now.getTime()))
