import { Prisma } from '@prisma/client'
import type { HorarioSemanal } from '@/services/delivery-channels/core/deliveryHours.service'
import { guardadoVivo } from '../alLlegar/vivo'
import { FOLIO_TIMEOUT_MINUTES, SALIDA_MARGEN_DESPUES_MIN } from '../constants'
import { ventanaDeSalida } from './ventanaDeSalida'

/**
 * Los plazos de un pedido de salida con su clase de HOY. `cierre`: cuándo cierra la barra ese día (sin barra a esa hora, la salida);
 * `pagarAntesDe`: hasta cuándo lo cobra la caja.
 */
export interface PlazosDeSalida {
  empieza: Date
  salida: Date
  clase: string
  /** La clienta de la reserva de HOY (la última de la cadena): sólo a ella se le dice su clase. */
  customerId: string | null
  cierre: Date
  pagarAntesDe: Date
  /** La clase sigue en pie, pero con el horario de hoy la barra no alcanza (`ventanaDeSalida`): puede ser un horario por corregir. */
  sinBarra?: true
}

/** La salida de HOY como viaja a la caja, al seguimiento y a «Mi cuenta»; `hora` en ISO. */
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

/**
 * Shake al salir (hz:a5bfc2b4:D1): lo ÚNICO que se enseña como plazo de lo apuntado (`valeHasta` guarda sólo un techo). UNA lectura para
 * toda la página, de uno o de varios negocios, que sigue los cambios de clase de cada reserva dentro del suyo. Sólo lee. No está en el mapa
 * sólo el que ya no tiene clase en pie (`claseEnPie`). Sin llegar (`llegoAt` nulo) se paga hasta el cierre; ya como folio, 30 min después
 * de llegar o de la salida, lo que sea más tarde; sin barra a esa hora, 30 min después de llegar.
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
      customerId: string | null
      empieza: Date
      salida: Date
      timezone: string | null
      hours: HorarioSemanal | null
      prepMinutes: number
    }>
  >(Prisma.sql`
    WITH RECURSIVE cadena AS (
      SELECT f.id, r."venueId", r."changedToReservationId", r.status, r."classSessionId", r."customerId"
      FROM unnest(${deSalida.map(f => f.id)}::text[], ${deSalida.map(f => f.venueId)}::text[],
        ${deSalida.map(f => f.salidaDeReservaId)}::text[]) AS f(id, "venueId", "reservaId")
      JOIN "Reservation" r ON r.id = f."reservaId" AND r."venueId" = f."venueId"
      UNION
      SELECT c.id, r."venueId", r."changedToReservationId", r.status, r."classSessionId", r."customerId"
      FROM cadena c JOIN "Reservation" r ON r.id = c."changedToReservationId" AND r."venueId" = c."venueId"
    )
    SELECT c.id, c."customerId", p.name AS clase, s."startsAt" AS empieza, s."endsAt" AS salida, v.timezone, o.hours,
      o."defaultPrepMinutes" AS "prepMinutes"
    FROM cadena c
    JOIN "ClassSession" s ON s.id = c."classSessionId" AND s."venueId" = c."venueId"
    JOIN "Product" p ON p.id = s."productId"
    JOIN "Venue" v ON v.id = c."venueId"
    JOIN "OnlineOrderingSettings" o ON o."venueId" = c."venueId"
    WHERE c."changedToReservationId" IS NULL AND c.status <> 'CANCELLED' AND s.status = 'SCHEDULED'`)

  const llegadas = new Map(deSalida.map(f => [f.id, f.llegoAt]))
  const plazos = new Map<string, PlazosDeSalida>()
  for (const { id, clase, customerId, empieza, salida, timezone, hours, prepMinutes } of leidas) {
    const ventana = ventanaDeSalida({ hours, timezone: timezone || 'America/Mexico_City', empieza, salida, prepMinutes })
    const cierre = ventana?.cierre ?? salida
    const llegoAt = llegadas.get(id)
    const plazo = { clase, customerId, empieza, salida, cierre, pagarAntesDe: cierre, ...(ventana ? {} : { sinBarra: true as const }) }
    if (llegoAt) {
      const alLlegar = llegoAt.getTime() + FOLIO_TIMEOUT_MINUTES * 60_000
      plazo.pagarAntesDe = new Date(ventana ? Math.max(alLlegar, salida.getTime() + SALIDA_MARGEN_DESPUES_MIN * 60_000) : alLlegar)
    }
    plazos.set(id, plazo)
  }
  return plazos
}

/** El plazo de un folio: el de su clase de hoy (leído con esa misma llegada) o, sin clase en pie, el de cualquiera: 30 min. */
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
 * Hasta cuándo se enseña que vale lo apuntado: el cierre de hoy mientras sigue vivo (sin barra a esa hora, su salida); ya cerrado, vencido o
 * sin clase, nunca después de ahora. Jamás el techo de 72 h de la columna.
 */
export const valeHastaDeHoy = (g: Parameters<typeof guardadoVivo>[0], hoy: PlazosDeSalida | undefined, now: Date): Date =>
  hoy && guardadoVivo(g, now) ? hoy.cierre : new Date(Math.min(g.valeHasta.getTime(), now.getTime()))

/**
 * El estado que ve la clienta de lo que guardó (vencido nadie lo marca). Lo apuntado para una salida, con su clase de HOY y sin esperar a que
 * `ajustarSalidas` lo escriba: sin clase en pie, cancelado; ya cerró la barra de ese día, vencido.
 */
export function estadoDeHoy(
  g: Parameters<typeof guardadoVivo>[0] & { salidaDeReservaId: string | null },
  hoy: PlazosDeSalida | undefined,
  now: Date,
): 'GUARDADO' | 'VENCIDO' | 'CANCELADO' {
  if (g.status !== 'GUARDADO') return 'CANCELADO'
  if (!guardadoVivo(g, now)) return 'VENCIDO'
  if (!g.salidaDeReservaId) return 'GUARDADO'
  if (!hoy) return 'CANCELADO'
  return hoy.cierre > now ? 'GUARDADO' : 'VENCIDO'
}
