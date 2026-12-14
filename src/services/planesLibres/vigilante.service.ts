/**
 * D8 (rumbo A del founder, 14-dic-2026): el vigilante de planes libres. Los caminos en línea hacen lo de develop; esta pasada, cada
 * 5 min y por lotes, deja al equipo dentro del tope en los negocios con contrato local, por si una carrera o un reinicio lo dejó
 * chueco. Con el interruptor apagado no existe ningún contrato local: la pasada lee una lista vacía y no toca nada.
 *
 * Sólo RECORTA, nunca prende a nadie (rumbo B de hz:4f44541a:D13, 13-dic: «nadie vuelve solo»; la dueña los regresa con «Volver a
 * activarlas»). Un negocio que perdió una cobertura hace menos de 24 h (un contrato local o un Básico) se deja para después, la misma
 * espera que el barrido del Básico de D13: una renovación tardía no apaga a quien sí pagó. Recorta bajo los candados de siempre
 * (invitaciones → tope) con `ajustarEquipoEn`, que marca `deactivatedBySeatCap`, y ahí vuelve a mirar la espera.
 *
 * El negocio que tiene pendiente su «Quién se queda» (`pendingSeatReconciliation`) lo recorta el fin de su plan clásico con esa
 * selección, no el vigilante (Codex b1b r7 #5).
 *
 * La otra mitad de A (una renovación clásica reactivada encima de un plan local) ya no existe: el founder eligió el 14-dic «un solo plan
 * cobrando a la vez» (`tienePlanClasicoConTarjeta`, docs/audit/2026-12-04-planes-libres/direccion-d8.md). Lo que esa regla no alcanza a
 * prevenir (un Checkout abierto antes de la cortesía que se paga después, un plan suspendido que vuelve al pagar, r7 #1 y #2) queda como
 * estado: un plan local vigente Y un plan clásico con tarjeta activo. El vigilante no adivina nada: lo ve y abre UN caso de dinero
 * (`CARD_PLAN_OVER_LOCAL_PLAN`, bandeja del SUPERADMIN, llave por fila de plan y contrato), con 🚨. No toca Stripe ni el contrato: decide
 * una persona (devolver o terminar uno de los dos).
 *
 * Idempotente: una segunda pasada encuentra al equipo dentro del tope y no cambia nada.
 * ponytail: el cursor vive en memoria (un reinicio empieza desde el primer negocio), como `plan-access-reconciliation`.
 */
import logger from '@/config/logger'
import type { Prisma } from '@prisma/client'
import { getActiveSeatCount, getPendingInvitationCount, lockSeatCap, topeDeUsuarios } from '@/services/access/seatCap.service'
import { ajustarEquipoEn, executeSeatReconciliation } from '@/services/dashboard/seatReconciliation.service'
import { BASIC_PLAN_DEFINITION_WHERE } from '@/services/launchCampaigns/basicPlanAccess'
import { abrirCasos } from '@/services/moneyCases/abrirCasos'
import { PAID_PLAN_TIER_CODES } from '@/services/access/repartoDePlanes'
import prisma from '@/utils/prismaClient'
import { retry, shouldRetryDbConnectionError } from '@/utils/retry'
import { finDeGraciaDe, GRACIA_DIAS, tienePlanClasicoConTarjeta } from './planQueManda'

const DIA_MS = 86_400_000
/** Negocios por pasada: acota el trabajo de cada vuelta. */
export const LOTE_DEL_VIGILANTE = 25
/** Tras perder una cobertura local, un día antes de recortar (D13, `SWEEP_GRACE_MS`). */
export const ESPERA_TRAS_PERDER_COBERTURA_MS = DIA_MS
/** Hasta cuántos días después de perder la cobertura se sigue mirando un negocio (unas pasadas perdidas no lo dejan fuera). */
const VENTANA_DIAS = 8

/** Caso de dinero: el negocio paga un plan clásico con tarjeta y además tiene un plan local vigente (dos planes a la vez). */
export const CATEGORIA_DOS_PLANES = 'CARD_PLAN_OVER_LOCAL_PLAN'
const OBLIGACIONES = ['PRUEBA', 'PREPAGO', 'CORTESIA']

export interface ResultadoDelVigilante {
  revisados: number
  recortados: number
  casosAbiertos: number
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
  const r: ResultadoDelVigilante = { revisados: grupos.length, recortados: 0, casosAbiertos: 0, fallidos: 0 }
  // Cada revisión por su lado: un negocio (o una revisión) que falla no detiene lo demás; la siguiente vuelta lo intenta otra vez.
  const intentar = async (venueId: string, fn: () => Promise<void>) => {
    try {
      await fn()
    } catch (error) {
      r.fallidos += 1
      logger.error('Vigilante de planes libres: negocio fallido', { venueId, error })
    }
  }
  for (const { venueId } of grupos) {
    await intentar(venueId, async () => {
      if (await vigilarNegocio(venueId, ahora)) r.recortados += 1
    })
    await intentar(venueId, async () => {
      r.casosAbiertos += await casoDeDosPlanes(venueId, ahora)
    })
  }
  if (r.recortados || r.casosAbiertos || r.fallidos) logger.info('Vigilante de planes libres', r)
  return r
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
/**
 * La selección de «Quién se queda» que la dueña guardó para el fin de su plan clásico: `'esperando'` mientras ese fin no llega (lo
 * recorta el fin del plan, con ella), `'vencida'` si su fecha ya pasó y nadie la aplicó (r8 #4: p. ej. el Pro terminó con una cortesía
 * sin límite vigente; la aplica el vigilante), o `null`.
 */
async function seleccionPendiente(db: Db, venueId: string, ahora: Date): Promise<'esperando' | 'vencida' | null> {
  const p = (await db.venue.findUnique({ where: { id: venueId }, select: { pendingSeatReconciliation: true } }))
    ?.pendingSeatReconciliation as { scheduledFor?: string } | null | undefined
  if (!p) return null
  const fecha = Date.parse(p.scheduledFor ?? '')
  return Number.isFinite(fecha) && fecha > ahora.getTime() ? 'esperando' : 'vencida'
}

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

/** El recorte de UN negocio: `true` si apagó a alguien. Idempotente. */
export async function vigilarNegocio(venueId: string, ahora: Date = new Date()): Promise<boolean> {
  // Sin candados primero (como develop): con una cobertura recién perdida, sin tope o con el equipo dentro, no se abre la transacción.
  if (await perdioCoberturaHaceMenosDeUnDia(prisma, venueId, ahora)) return false
  const seleccion = await seleccionPendiente(prisma, venueId, ahora)
  if (seleccion === 'esperando') return false
  const cap = await topeDeUsuarios(venueId, ahora)
  if (cap === null) return false
  const [activos, pendientes] = await Promise.all([getActiveSeatCount(venueId), getPendingInvitationCount(venueId)])
  if (activos + pendientes <= cap) return false
  // Una selección que ya venció sin aplicarse: el recorte de siempre la aplica (salvo que mande otro plan) y la borra (r8 #4).
  if (seleccion === 'vencida') {
    const apagados = await executeSeatReconciliation(venueId)
    if (apagados > 0)
      logger.warn('🪑 Vigilante de planes libres: se aplicó la selección de «Quién se queda» que quedó sin aplicar', { venueId, apagados })
    return apagados > 0
  }
  // Bajo los candados de siempre (invitaciones FOR UPDATE → tope), con el reloj de DESPUÉS de esperarlos: si mientras tanto venció una
  // cobertura (r6 #5) o llegó otra, se ve aquí. Nunca prende a nadie; apaga con la marca de «Volver a activarlas».
  const apagados = await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT "id" FROM "Invitation" WHERE "venueId" = ${venueId} AND "status" = 'PENDING' FOR UPDATE`
    await lockSeatCap(tx, [venueId])
    const despues = new Date()
    if ((await perdioCoberturaHaceMenosDeUnDia(tx, venueId, despues)) || (await seleccionPendiente(tx, venueId, despues)) !== null) return 0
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

/**
 * r7 #1/#2: ¿el negocio tiene a la vez un plan local vigente (la misma regla que `hayObligacionLocal`) y un plan clásico con tarjeta
 * activo? Abre UN caso de dinero por cada pareja (la llave no lo repite). Devuelve cuántos nacieron.
 */
export async function casoDeDosPlanes(venueId: string, ahora: Date = new Date()): Promise<number> {
  if (!(await tienePlanClasicoConTarjeta(prisma, venueId))) return 0
  // Los planes locales vigentes, y los que dejaron de cubrir hace menos de un día (r8 #1: el cruce pudo durar menos que una vuelta).
  const haceUnDia = ahora.getTime() - ESPERA_TRAS_PERDER_COBERTURA_MS
  const locales = (
    await prisma.contratoLocal.findMany({
      where: { venueId, tipo: { in: OBLIGACIONES }, ...relevantesDesde(ahora) },
      select: { id: true, tipo: true, planId: true, endsAt: true, endedAt: true },
      take: 20,
    })
  ).filter(c => coberturaPerdidaEn(c).getTime() > haceUnDia)
  if (locales.length === 0) return 0
  const filas = await prisma.venueFeature.findMany({
    where: { venueId, active: true, stripeSubscriptionId: { not: null }, feature: { code: { in: [...PAID_PLAN_TIER_CODES] } } },
    select: { id: true, stripeSubscriptionId: true, updatedAt: true, feature: { select: { code: true } } },
    take: 5,
  })
  const nacieron = await abrirCasos(
    prisma,
    filas.flatMap(f =>
      // Vigente ahora, o ya vencido pero la fila del plan con tarjeta no se ha vuelto a escribir desde entonces (se activó antes).
      locales
        .filter(c => ahora < coberturaPerdidaEn(c) || f.updatedAt < coberturaPerdidaEn(c))
        .map(c => ({
          category: CATEGORIA_DOS_PLANES,
          // r8 #2: con la suscripción en la llave: una nueva en la misma fila de plan no se esconde tras un caso ya cerrado.
          key: `${f.id}:${f.stripeSubscriptionId}:${c.id}`,
          venueId,
          amount: null,
          expectedState: { regla: 'un solo plan cobrando a la vez', contratoLocal: c.id },
          observedState: {
            subscriptionId: f.stripeSubscriptionId,
            plan: f.feature.code,
            contratoLocal: { id: c.id, tipo: c.tipo, planId: c.planId },
          },
        })),
    ),
  )
  if (nacieron > 0)
    logger.warn('🚨 Vigilante de planes libres: el negocio paga un plan con tarjeta y tiene un plan local vigente; se abrió el caso', {
      venueId,
      casos: nacieron,
    })
  return nacieron
}
