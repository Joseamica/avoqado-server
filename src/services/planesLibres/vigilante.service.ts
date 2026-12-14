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
 * La otra mitad de A (una renovación clásica reactivada encima de un plan local) ya no existe: el founder eligió el 14-dic «un solo plan
 * cobrando a la vez» (`tienePlanClasicoConTarjeta`, docs/audit/2026-12-04-planes-libres/direccion-d8.md).
 *
 * Idempotente: una segunda pasada encuentra al equipo dentro del tope y no cambia nada.
 * ponytail: el cursor vive en memoria (un reinicio empieza desde el primer negocio), como `plan-access-reconciliation`.
 */
import logger from '@/config/logger'
import type { Prisma } from '@prisma/client'
import { getActiveSeatCount, getPendingInvitationCount, lockSeatCap, topeDeUsuarios } from '@/services/access/seatCap.service'
import { ajustarEquipoEn } from '@/services/dashboard/seatReconciliation.service'
import { BASIC_PLAN_DEFINITION_WHERE } from '@/services/launchCampaigns/basicPlanAccess'
import prisma from '@/utils/prismaClient'
import { retry, shouldRetryDbConnectionError } from '@/utils/retry'
import { finDeGraciaDe, GRACIA_DIAS } from './planQueManda'

const DIA_MS = 86_400_000
/** Negocios por pasada: acota el trabajo de cada vuelta. */
export const LOTE_DEL_VIGILANTE = 25
/** Tras perder una cobertura local, un día antes de recortar (D13, `SWEEP_GRACE_MS`). */
export const ESPERA_TRAS_PERDER_COBERTURA_MS = DIA_MS
/** Hasta cuántos días después de perder la cobertura se sigue mirando un negocio (unas pasadas perdidas no lo dejan fuera). */
const VENTANA_DIAS = 8

export interface ResultadoDelVigilante {
  revisados: number
  recortados: number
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
  const r: ResultadoDelVigilante = { revisados: grupos.length, recortados: 0, fallidos: 0 }
  for (const { venueId } of grupos) {
    try {
      if (await vigilarNegocio(venueId, ahora)) r.recortados += 1
    } catch (error) {
      // Un negocio que falla no detiene a los demás: la siguiente vuelta lo intenta otra vez.
      r.fallidos += 1
      logger.error('Vigilante de planes libres: negocio fallido', { venueId, error })
    }
  }
  if (r.recortados || r.fallidos) logger.info('Vigilante de planes libres', r)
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
