/**
 * D8 (rumbo A del founder, 14-dic-2026): el vigilante de planes libres. Los caminos en línea hacen lo de develop; esta pasada, cada
 * 5 min y por lotes, deja en su lugar lo que una carrera o un reinicio pudo dejar chueco en los negocios con contrato local. Con el
 * interruptor apagado no existe ningún contrato local: la pasada lee una lista vacía y no toca nada.
 *
 * 1. **El equipo dentro del tope.** Sólo RECORTA, nunca prende a nadie (rumbo B de hz:4f44541a:D13, 13-dic: «nadie vuelve solo»;
 *    la dueña los regresa con «Volver a activarlas»). Recorta con `executeSeatReconciliation`, que marca `deactivatedBySeatCap`
 *    (así salen en ese aviso) y toma los candados de siempre. Un negocio que perdió una cobertura local hace menos de 24 h se deja
 *    para después (la misma espera que el barrido del Básico de D13): una renovación tardía no apaga a quien sí pagó.
 * 2. **Ninguna renovación clásica reactivada a destiempo encima de un plan local** (Codex b1b r4 #1). «Reactivar» se niega con un
 *    plan local vigente, pero su llamada a Stripe puede caer después de soltar su candado. La señal es la bitácora: la dueña programó
 *    el fin (`PLAN_CANCEL_SCHEDULED`), no hay `PLAN_REACTIVATED` después, y Stripe dice que renueva. Entonces se vuelve a programar
 *    el fin, FUERA de todo candado, con 🚨 y `ActivityLog`. Una suscripción que ya renovaba antes del plan local (sin fin programado,
 *    o reactivada con su bitácora) no se toca: la cortesía encima de un Pro que se paga es legítima.
 *
 * Idempotente: una segunda pasada encuentra al equipo dentro del tope y la suscripción programada, y no cambia nada.
 * ponytail: el cursor vive en memoria (un reinicio empieza desde el primer negocio), como `plan-access-reconciliation`.
 */
import logger from '@/config/logger'
import { getActiveSeatCount, getPendingInvitationCount, topeDeUsuarios } from '@/services/access/seatCap.service'
import { PAID_PLAN_TIER_CODES } from '@/services/access/basePlan.service'
import { logAction } from '@/services/dashboard/activity-log.service'
import { executeSeatReconciliation } from '@/services/dashboard/seatReconciliation.service'
import { retrievePlanSubscription, setSubscriptionCancelAtPeriodEnd } from '@/services/stripe.service'
import prisma from '@/utils/prismaClient'
import { retry, shouldRetryDbConnectionError } from '@/utils/retry'
import { finDeGraciaDe, GRACIA_DIAS, hayObligacionLocal } from './planQueManda'

const DIA_MS = 86_400_000
/** Negocios por pasada: acota el trabajo y las llamadas a Stripe. */
export const LOTE_DEL_VIGILANTE = 25
/** Tras perder una cobertura local, un día antes de recortar (D13, `SWEEP_GRACE_MS`). */
export const ESPERA_TRAS_PERDER_COBERTURA_MS = DIA_MS
/** Hasta cuántos días después de perder la cobertura se sigue mirando un negocio (unas pasadas perdidas no lo dejan fuera). */
const VENTANA_DIAS = 8
/** Lo que se lee de la renovación clásica en Stripe. */
const SIGUE_COBRANDO = ['active', 'trialing', 'past_due']
export const ACCION_RENOVACION_DETENIDA = 'PLAN_RENEWAL_STOPPED_OVER_LOCAL_PLAN'

export interface ResultadoDelVigilante {
  revisados: number
  recortados: number
  renovacionesDetenidas: number
  fallidos: number
}

let cursor: string | null = null

const relevantesDesde = (ahora: Date) => {
  const desde = new Date(ahora.getTime() - (GRACIA_DIAS + VENTANA_DIAS) * DIA_MS)
  return { OR: [{ endedAt: null, endsAt: { gt: desde } }, { endedAt: { gt: desde } }] }
}

/** Una pasada: el siguiente lote de negocios con un contrato local vivo o vencido hace poco. Nunca lanza por un negocio. */
export async function pasadaDelVigilante(ahora: Date = new Date()): Promise<ResultadoDelVigilante> {
  // Lectura de entrada con reintento (`.claude/rules/cron-jobs.md`): pura, segura de repetir en la estampida del minuto en punto.
  const grupos = await retry(
    () =>
      prisma.contratoLocal.groupBy({
        by: ['venueId'],
        where: { ...relevantesDesde(ahora), ...(cursor ? { venueId: { gt: cursor } } : {}) },
        orderBy: { venueId: 'asc' },
        take: LOTE_DEL_VIGILANTE,
      }),
    { retries: 2, initialDelay: 1500, shouldRetry: shouldRetryDbConnectionError, context: 'vigilante-planes-libres.groupBy' },
  )
  // Fin de la lista: la siguiente pasada vuelve a empezar.
  cursor = grupos.length === LOTE_DEL_VIGILANTE ? grupos[grupos.length - 1].venueId : null
  const r: ResultadoDelVigilante = { revisados: grupos.length, recortados: 0, renovacionesDetenidas: 0, fallidos: 0 }
  for (const { venueId } of grupos) {
    try {
      const hecho = await vigilarNegocio(venueId, ahora)
      if (hecho.recortado) r.recortados += 1
      if (hecho.renovacionDetenida) r.renovacionesDetenidas += 1
    } catch (error) {
      // Un negocio que falla no detiene a los demás: la siguiente vuelta lo intenta otra vez.
      r.fallidos += 1
      logger.error('Vigilante de planes libres: negocio fallido', { venueId, error })
    }
  }
  if (r.recortados || r.renovacionesDetenidas || r.fallidos) logger.info('Vigilante de planes libres', r)
  return r
}

/** Lo que el vigilante revisa en UN negocio: el recorte y la renovación clásica. Idempotente. */
export async function vigilarNegocio(
  venueId: string,
  ahora: Date = new Date(),
): Promise<{ recortado: boolean; renovacionDetenida: boolean }> {
  const contratos = await prisma.contratoLocal.findMany({
    where: { venueId, ...relevantesDesde(ahora) },
    select: { tipo: true, endsAt: true, endedAt: true },
    take: 50,
  })
  return {
    recortado: await recortarSiNoCabe(venueId, contratos, ahora),
    renovacionDetenida: await detenerRenovacionEncimaDeLoLocal(venueId, ahora),
  }
}

/** Sólo para pruebas: la pasada vuelve a empezar desde el primer negocio. */
export function reiniciarCursorDelVigilante(): void {
  cursor = null
}

/** Cuándo dejó de cubrir un contrato: al terminarse antes (`endedAt`) o al acabar su gracia, lo primero. */
const coberturaPerdidaEn = (c: { tipo: string; endsAt: Date; endedAt: Date | null }): Date => {
  const fin = finDeGraciaDe(c.tipo, c.endsAt)
  return c.endedAt && c.endedAt < fin ? c.endedAt : fin
}

async function recortarSiNoCabe(
  venueId: string,
  contratos: Array<{ tipo: string; endsAt: Date; endedAt: Date | null }>,
  ahora: Date,
): Promise<boolean> {
  const hace24h = ahora.getTime() - ESPERA_TRAS_PERDER_COBERTURA_MS
  if (contratos.some(c => coberturaPerdidaEn(c).getTime() > hace24h && coberturaPerdidaEn(c) <= ahora)) return false
  // Sin candados primero (como develop): sin tope, o con el equipo dentro, no se abre la transacción. Si no cabe,
  // `executeSeatReconciliation` vuelve a leer el tope y el equipo bajo los candados de invitaciones y del tope.
  const cap = await topeDeUsuarios(venueId, ahora)
  if (cap === null) return false
  const [activos, pendientes] = await Promise.all([getActiveSeatCount(venueId), getPendingInvitationCount(venueId)])
  if (activos + pendientes <= cap) return false
  const apagados = await executeSeatReconciliation(venueId)
  logger.warn('🪑 Vigilante de planes libres: el equipo no cabía en su tope y se recortó', { venueId, cap, activos, pendientes, apagados })
  return true
}

async function detenerRenovacionEncimaDeLoLocal(venueId: string, ahora: Date): Promise<boolean> {
  if (!(await hayObligacionLocal(venueId, ahora))) return false
  const filas = await prisma.venueFeature.findMany({
    where: { venueId, stripeSubscriptionId: { not: null }, feature: { code: { in: [...PAID_PLAN_TIER_CODES] } } },
    select: { id: true, stripeSubscriptionId: true },
    take: 5,
  })
  let detenida = false
  for (const fila of filas) {
    const subscriptionId = fila.stripeSubscriptionId as string
    const deEsta = { entity: 'VenueFeature', entityId: fila.id, data: { path: ['subscriptionId'], equals: subscriptionId } }
    // La última vez que se programó el fin (la dueña, o este mismo vigilante).
    const fin = await prisma.activityLog.findFirst({
      where: { ...deEsta, action: { in: ['PLAN_CANCEL_SCHEDULED', ACCION_RENOVACION_DETENIDA] } },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    })
    if (!fin) continue
    const reactivada = await prisma.activityLog.findFirst({
      where: { ...deEsta, action: 'PLAN_REACTIVATED', createdAt: { gt: fin.createdAt } },
      select: { id: true },
    })
    if (reactivada) continue
    // Stripe, fuera de todo candado: el estado de cada pasada (la escritura tardía de «Reactivar» puede caer después de la primera).
    const sub = await retrievePlanSubscription(subscriptionId)
    if (sub.cancelAtPeriodEnd || !SIGUE_COBRANDO.includes(sub.status)) continue
    await setSubscriptionCancelAtPeriodEnd(subscriptionId, true)
    logger.warn('🚨 Vigilante de planes libres: una renovación clásica se reactivó encima de un plan local; se volvió a programar su fin', {
      venueId,
      subscriptionId,
    })
    await logAction({
      venueId,
      action: ACCION_RENOVACION_DETENIDA,
      entity: 'VenueFeature',
      entityId: fila.id,
      data: { subscriptionId, motivo: 'renovacion-reactivada-encima-de-un-plan-local' },
    })
    detenida = true
  }
  return detenida
}
