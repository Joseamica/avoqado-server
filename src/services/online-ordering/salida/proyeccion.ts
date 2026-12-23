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
  /** ISO: a qué hora sale solo a la barra. Sólo mientras espera, ya pagado: es lo que dice que espera. A ella, también con `motivo`. */
  sale?: string
  /**
   * ISO, sólo a la caja y sólo sin pagar: a qué hora se prepararía. No es `sale`: todavía no espera nada. La caja que lo cobra sin internet es
   * la única que sabe que ya está pagado, y con esto dice que ya toca.
   */
  prepararA?: string
  /** Sólo para la clienta y sólo mientras espera, o si ya salió y la barra lo confirma con ella: por qué conviene que hable con la barra. */
  motivo?: 'CLASE_CANCELADA' | 'BARRA_CERRADA'
}
export const salidaALaVista = (hoy: PlazosDeSalida): SalidaALaVista => ({ hora: hoy.salida.toISOString(), clase: hoy.clase })

interface FilaDeSalida {
  id: string
  venueId: string
  salidaDeReservaId: string | null
}

/** La clase de HOY de un pedido, siga o no en pie, con el horario y la preparación de su negocio. */
export interface ClaseDeSalida {
  id: string
  clase: string
  customerId: string | null
  empieza: Date
  salida: Date
  /** Lo mismo que `claseEnPie`. */
  enPie: boolean
  /** Cuándo se canceló: su lugar o, si no, la clase. */
  canceladaEn: Date | null
  timezone: string
  hours: HorarioSemanal | null
  prepMinutes: number
}

/**
 * UNA lectura para toda la página, de uno o de varios negocios: sigue los cambios de clase de cada reserva dentro del suyo. La hora es la de
 * la clase; la de una reserva cancelada, la que la reserva tenía: si el estudio mueve después esa clase, ya no la mueve a ella. No está
 * quien ya no tiene reserva.
 */
export function clasesDeSalida(db: Prisma.TransactionClient, filas: FilaDeSalida[]): Promise<ClaseDeSalida[]> {
  return db.$queryRaw<ClaseDeSalida[]>(Prisma.sql`
    WITH RECURSIVE cadena AS (
      SELECT f.id, r."venueId", r."changedToReservationId", r.status, r."classSessionId", r."customerId", r."startsAt", r."endsAt",
        r."cancelledAt"
      FROM unnest(${filas.map(f => f.id)}::text[], ${filas.map(f => f.venueId)}::text[],
        ${filas.map(f => f.salidaDeReservaId)}::text[]) AS f(id, "venueId", "reservaId")
      JOIN "Reservation" r ON r.id = f."reservaId" AND r."venueId" = f."venueId"
      UNION
      SELECT c.id, r."venueId", r."changedToReservationId", r.status, r."classSessionId", r."customerId", r."startsAt", r."endsAt",
        r."cancelledAt"
      FROM cadena c JOIN "Reservation" r ON r.id = c."changedToReservationId" AND r."venueId" = c."venueId"
    )
    SELECT c.id, c."customerId", p.name AS clase,
      CASE WHEN c.status = 'CANCELLED' THEN c."startsAt" ELSE s."startsAt" END AS empieza,
      CASE WHEN c.status = 'CANCELLED' THEN c."endsAt" ELSE s."endsAt" END AS salida,
      c.status <> 'CANCELLED' AND s.status = 'SCHEDULED' AS "enPie",
      CASE WHEN c.status = 'CANCELLED' THEN c."cancelledAt" ELSE s."cancelledAt" END AS "canceladaEn",
      COALESCE(NULLIF(v.timezone, ''), 'America/Mexico_City') AS timezone, o.hours, o."defaultPrepMinutes" AS "prepMinutes"
    FROM cadena c
    JOIN "ClassSession" s ON s.id = c."classSessionId" AND s."venueId" = c."venueId"
    JOIN "Product" p ON p.id = s."productId"
    JOIN "Venue" v ON v.id = c."venueId"
    JOIN "OnlineOrderingSettings" o ON o."venueId" = c."venueId"
    WHERE c."changedToReservationId" IS NULL`)
}

/** El plazo de una clase con su ventana de la barra (`null`: a esa hora no la hay), sin llegada: se paga hasta el cierre. */
export function plazoDe(c: ClaseDeSalida, ventana: ReturnType<typeof ventanaDeSalida>): PlazosDeSalida {
  const { clase, customerId, empieza, salida } = c
  const cierre = ventana?.cierre ?? salida
  return { clase, customerId, empieza, salida, cierre, pagarAntesDe: cierre, ...(ventana ? {} : { sinBarra: true as const }) }
}

/**
 * Shake al salir (hz:a5bfc2b4:D1): lo ÚNICO que se enseña como plazo de lo apuntado (`valeHasta` guarda sólo un techo). Una lectura por
 * página (`clasesDeSalida`). No está en el mapa sólo el que ya no tiene clase en pie (`claseEnPie`). Sin llegar (`llegoAt` nulo) se paga
 * hasta el cierre; ya como folio, 30 min después de llegar o de la salida, lo que sea más tarde; sin barra a esa hora, 30 min después de
 * llegar.
 */
export async function plazosDeSalida(
  db: Prisma.TransactionClient,
  filas: Array<FilaDeSalida & { llegoAt?: Date | null }>,
): Promise<Map<string, PlazosDeSalida>> {
  const deSalida = filas.filter(f => f.salidaDeReservaId)
  if (deSalida.length === 0) return new Map()
  const llegadas = new Map(deSalida.map(f => [f.id, f.llegoAt]))
  const plazos = new Map<string, PlazosDeSalida>()
  for (const c of await clasesDeSalida(db, deSalida)) {
    if (!c.enPie) continue
    const ventana = ventanaDeSalida(c)
    const plazo = plazoDe(c, ventana)
    const llegoAt = llegadas.get(c.id)
    if (llegoAt) {
      const alLlegar = llegoAt.getTime() + FOLIO_TIMEOUT_MINUTES * 60_000
      plazo.pagarAntesDe = new Date(ventana ? Math.max(alLlegar, c.salida.getTime() + SALIDA_MARGEN_DESPUES_MIN * 60_000) : alLlegar)
    }
    plazos.set(c.id, plazo)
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
