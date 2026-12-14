/**
 * D8 (rumbo A del founder, 14-dic-2026): el vigilante de planes libres. Los caminos en línea hacen lo de develop; esta pasada, cada
 * 5 min y por lotes, deja en su lugar lo que una carrera o un reinicio pudo dejar chueco en los negocios con contrato local. Con el
 * interruptor apagado no existe ningún contrato local: la pasada lee una lista vacía y no toca nada.
 *
 * 1. **El equipo dentro del tope.** Sólo RECORTA, nunca prende a nadie (rumbo B de hz:4f44541a:D13, 13-dic: «nadie vuelve solo»;
 *    la dueña los regresa con «Volver a activarlas»). Un negocio que perdió una cobertura local hace menos de 24 h se deja
 *    para después (la misma espera que el barrido del Básico de D13): una renovación tardía no apaga a quien sí pagó. Recorta bajo los candados
 *    de siempre (invitaciones → tope) con `ajustarEquipoEn`, que marca `deactivatedBySeatCap`, y ahí vuelve a mirar la espera.
 * 2. **Ninguna renovación clásica reactivada a destiempo encima de un plan local** (Codex b1b r4 #1, r5 #3–#5). «Reactivar» se niega
 *    con un plan local vigente, pero su escritura en Stripe puede caer después de soltar su candado si su transacción no terminó. Esa
 *    transacción deja entonces la marca `PLAN_REACTIVATION_UNCONFIRMED` (`setCancelIntent`). Si después de la marca no hay un
 *    `PLAN_REACTIVATED`, un plan local se escribió entre 1 min antes y 30 min después de ella (lo que tarda la escritura de Stripe con
 *    sus reintentos), y Stripe dice que renueva, se vuelve a programar el fin FUERA de todo candado, con 🚨 y `ActivityLog`; si Stripe
 *    ya cobró un periodo nuevo, abre un caso de dinero. Una suscripción que renovaba antes (una reactivación que sí terminó, o un Pro
 *    que nunca se programó para terminar) no se toca: la cortesía encima de un Pro que se paga es legítima.
 *
 * Idempotente: una segunda pasada encuentra al equipo dentro del tope y la suscripción programada, y no cambia nada.
 * ponytail: el cursor vive en memoria (un reinicio empieza desde el primer negocio), como `plan-access-reconciliation`.
 */
import logger from '@/config/logger'
import type { Prisma } from '@prisma/client'
import { getActiveSeatCount, getPendingInvitationCount, lockSeatCap, topeDeUsuarios } from '@/services/access/seatCap.service'
import { PAID_PLAN_TIER_CODES } from '@/services/access/basePlan.service'
import { logAction } from '@/services/dashboard/activity-log.service'
import { ajustarEquipoEn } from '@/services/dashboard/seatReconciliation.service'
import { BASIC_PLAN_DEFINITION_WHERE } from '@/services/launchCampaigns/basicPlanAccess'
import { abrirCasos } from '@/services/moneyCases/abrirCasos'
import { retrievePlanSubscription, setSubscriptionCancelAtPeriodEnd } from '@/services/stripe.service'
import prisma from '@/utils/prismaClient'
import { retry, shouldRetryDbConnectionError } from '@/utils/retry'
import { finDeGraciaDe, GRACIA_DIAS, REACTIVACION_SIN_CONFIRMAR } from './planQueManda'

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
/** Caso de dinero: Stripe cobró un periodo de la renovación clásica reactivada encima del plan local. */
export const CATEGORIA_RENOVACION_ENCIMA = 'CLASSIC_RENEWAL_CHARGED_OVER_LOCAL_PLAN'
/** Desde la marca de «Reactivar» sin confirmar: hasta cuándo un plan local escrito pudo cruzarse con su escritura en Stripe. */
const CRUCE_ANTES_MS = 60_000
const CRUCE_DESPUES_MS = 30 * 60_000
const OBLIGACIONES = ['PRUEBA', 'PREPAGO', 'CORTESIA']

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
    select: { tipo: true, endsAt: true, endedAt: true, createdAt: true, updatedAt: true },
    take: 50,
  })
  // Cada paso por su lado (r5 #5): un error en el recorte no deja sin revisar la renovación en esa vuelta. El primero se propaga.
  let error: unknown
  const paso = async (fn: () => Promise<boolean>) => {
    try {
      return await fn()
    } catch (e) {
      error ??= e
      return false
    }
  }
  const recortado = await paso(() => recortarSiNoCabe(venueId, ahora))
  const renovacionDetenida = await paso(() => detenerRenovacionEncimaDeLoLocal(venueId, contratos, ahora))
  if (error) throw error
  return { recortado, renovacionDetenida }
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

type Db = Prisma.TransactionClient | typeof prisma

/**
 * ¿Perdió una cobertura hace menos de un día? Un contrato local (`endedAt` o el fin de su gracia) o un Básico (su renovación se cobra
 * ~1 h después de acabar: la misma espera que su barrido, D13). Se pregunta antes de los candados y otra vez bajo ellos (r6 #5).
 */
async function perdioCoberturaHaceMenosDeUnDia(db: Db, venueId: string, ahora: Date): Promise<boolean> {
  const hace24h = new Date(ahora.getTime() - ESPERA_TRAS_PERDER_COBERTURA_MS)
  const contratos = await db.contratoLocal.findMany({
    where: { venueId, ...relevantesDesde(ahora) },
    select: { tipo: true, endsAt: true, endedAt: true },
    take: 50,
  })
  if (contratos.some(c => coberturaPerdidaEn(c) > hace24h && coberturaPerdidaEn(c) <= ahora)) return true
  const basico = await db.capabilityGrant.findFirst({
    where: { venueId, endsAt: { gt: hace24h, lte: ahora }, contract: { publication: { definition: BASIC_PLAN_DEFINITION_WHERE } } },
    select: { id: true },
  })
  return basico !== null
}

async function recortarSiNoCabe(venueId: string, ahora: Date): Promise<boolean> {
  // Sin candados primero (como develop): con una cobertura recién perdida, sin tope o con el equipo dentro, no se abre la transacción.
  if (await perdioCoberturaHaceMenosDeUnDia(prisma, venueId, ahora)) return false
  const cap = await topeDeUsuarios(venueId, ahora)
  if (cap === null) return false
  const [activos, pendientes] = await Promise.all([getActiveSeatCount(venueId), getPendingInvitationCount(venueId)])
  if (activos + pendientes <= cap) return false
  // Bajo los candados de siempre (invitaciones FOR UPDATE → tope), con el reloj de DESPUÉS de esperarlos: si mientras tanto venció una
  // cobertura (r6 #5) o llegó otra, se ve aquí. Nunca prende a nadie; apaga con la marca de «Volver a activarlas».
  const apagados = await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT "id" FROM "Invitation" WHERE "venueId" = ${venueId} AND "status" = 'PENDING' FOR UPDATE`
    await lockSeatCap(tx, [venueId])
    const despues = new Date()
    if (await perdioCoberturaHaceMenosDeUnDia(tx, venueId, despues)) return 0
    return ajustarEquipoEn(tx, venueId, { cap: await topeDeUsuarios(venueId, despues, tx) })
  })
  if (apagados > 0)
    logger.warn('🪑 Vigilante de planes libres: el equipo no cabía en su tope y se recortó', {
      venueId,
      cap,
      activos,
      pendientes,
      apagados,
    })
  return apagados > 0
}

type Contrato = { tipo: string; endsAt: Date; endedAt: Date | null; createdAt: Date; updatedAt: Date }

async function detenerRenovacionEncimaDeLoLocal(venueId: string, contratos: Contrato[], ahora: Date): Promise<boolean> {
  // Las obligaciones locales vigentes (la misma regla que `hayObligacionLocal`) y cuándo se escribió cada una por última vez.
  const vivas = contratos.filter(c => !c.endedAt && OBLIGACIONES.includes(c.tipo) && ahora < finDeGraciaDe(c.tipo, c.endsAt))
  if (vivas.length === 0) return false
  const filas = await prisma.venueFeature.findMany({
    where: { venueId, stripeSubscriptionId: { not: null }, feature: { code: { in: [...PAID_PLAN_TIER_CODES] } } },
    select: { id: true, stripeSubscriptionId: true },
    take: 5,
  })
  let detenida = false
  for (const fila of filas) {
    const subscriptionId = fila.stripeSubscriptionId as string
    const deEsta = { entity: 'VenueFeature', entityId: fila.id, data: { path: ['subscriptionId'], equals: subscriptionId } }
    const marca = await prisma.activityLog.findFirst({
      where: { ...deEsta, action: REACTIVACION_SIN_CONFIRMAR },
      orderBy: { createdAt: 'desc' },
      select: { id: true, createdAt: true },
    })
    if (!marca) continue
    const confirmada = () =>
      prisma.activityLog.findFirst({
        where: { ...deEsta, action: 'PLAN_REACTIVATED', createdAt: { gt: marca.createdAt } },
        select: { id: true },
      })
    if (await confirmada()) continue
    const t = marca.createdAt.getTime()
    const escritaEn = (c: Contrato) => Math.max(c.createdAt.getTime(), c.updatedAt.getTime())
    if (!vivas.some(c => escritaEn(c) >= t - CRUCE_ANTES_MS && escritaEn(c) <= t + CRUCE_DESPUES_MS)) continue
    // Stripe, fuera de todo candado y en cada pasada (la escritura tardía puede volver a caer después de la primera corrección).
    const sub = await retrievePlanSubscription(subscriptionId)
    if (sub.cancelAtPeriodEnd || !SIGUE_COBRANDO.includes(sub.status)) continue
    if (await confirmada()) continue // la dueña reactivó bien mientras se leía Stripe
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
      data: { subscriptionId, marca: marca.id, motivo: 'renovacion-reactivada-encima-de-un-plan-local' },
    })
    // Regla de dinero: si Stripe ya empezó (y cobró) un periodo después de la marca, ese cobro queda como caso hasta devolverlo.
    const inicio = sub.currentPeriodStart
    if (inicio && inicio.getTime() > t)
      await abrirCasos(prisma, [
        {
          category: CATEGORIA_RENOVACION_ENCIMA,
          key: `${subscriptionId}:${inicio.toISOString()}`,
          venueId,
          amount: null,
          expectedState: { subscriptionId, renovacion: 'programada para terminar (había un plan local vigente)' },
          observedState: { subscriptionId, periodoCobradoDesde: inicio.toISOString(), precioDeListaCentavos: sub.grossAmountCents },
        },
      ])
    detenida = true
  }
  return detenida
}
