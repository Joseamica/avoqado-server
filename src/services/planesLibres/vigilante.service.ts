/**
 * D8 (rumbo A del founder, 14-dic-2026): el vigilante de planes libres. Los caminos en línea hacen lo de develop; esta pasada, cada
 * 5 min y por lotes, deja al equipo dentro del tope en los negocios con contrato local, por si una carrera o un reinicio lo dejó
 * chueco. Con el interruptor apagado no existe ningún contrato local: la pasada lee una lista vacía y no toca nada.
 *
 * Sólo RECORTA, nunca prende a nadie (rumbo B de hz:4f44541a:D13, 13-dic: «nadie vuelve solo»; la dueña los regresa con «Volver a
 * activarlas»). Un negocio que perdió una cobertura hace menos de 24 h (un contrato local o un Básico) se deja para después, la misma
 * espera que el barrido del Básico de D13: una renovación tardía no apaga a quien sí pagó. Recorta con `executeSeatReconciliation`, el de
 * siempre (invitaciones → tope, marca `deactivatedBySeatCap`), que le vuelve a preguntar la espera bajo los candados.
 *
 * «Quién se queda» (`pendingSeatReconciliation`): mientras su fecha no llega, recorta el fin de su plan clásico, con esa selección, no
 * el vigilante (r7 #5); si su fecha ya pasó sin aplicarse, el recorte de siempre la aplica y la borra (r8 #4).
 *
 * La otra mitad de A (una renovación clásica reactivada encima de un plan local) ya no existe: el founder eligió el 14-dic «un solo plan
 * cobrando a la vez» y, en la parada 3, prevenirlo en el origen (docs/audit/2026-12-04-planes-libres/direccion-d8.md): un plan local no
 * nace mientras Stripe pueda cobrarle un plan a ese negocio (`exigirQueStripeNoCobreUnPlan`).
 *
 * E7: también los cortes con tarjeta. El barrido termina el contrato v2 (`endedAt` = fin de su último periodo + 3 días) y no recorta
 * (decisión 3 de D: un solo escritor del recorte); este vigilante lo ve entre sus candidatos y lo recorta con la misma espera de 24 h,
 * medida desde que el negocio de verdad perdió el plan: el fin de la gracia del v2 (o su `endedAt`, si terminó antes) o, si una prórroga
 * cubrió la espera de un cobro, el fin de esa prórroga (un contrato local más). Gana el más reciente.
 *
 * Idempotente: una segunda pasada encuentra al equipo dentro del tope y no cambia nada.
 * ponytail: el cursor vive en memoria (un reinicio empieza desde el primer negocio), como `plan-access-reconciliation`.
 */
import logger from '@/config/logger'
import type { Prisma } from '@prisma/client'
import { getActiveSeatCount, getPendingInvitationCount, topeDeUsuarios } from '@/services/access/seatCap.service'
import { executeSeatReconciliation } from '@/services/dashboard/seatReconciliation.service'
import { BASIC_PLAN_DEFINITION_WHERE } from '@/services/launchCampaigns/basicPlanAccess'
import prisma from '@/utils/prismaClient'
import { DEMO_VENUE_STATUSES } from '@/lib/venueStatus.constants'
import { retry, shouldRetryDbConnectionError } from '@/utils/retry'
import { finDeGraciaDe, GRACIA_DIAS, masGracia } from './planQueManda'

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

const desdeDe = (ahora: Date) => new Date(ahora.getTime() - (GRACIA_DIAS + VENTANA_DIAS) * DIA_MS)
const relevantesDesde = (ahora: Date) => {
  const desde = desdeDe(ahora)
  return { OR: [{ endedAt: null, endsAt: { gt: desde } }, { endedAt: { gt: desde } }] }
}
/** E7: los contratos v2 terminados hace poco (el corte con tarjeta del barrido). */
const v2TerminadosDesde = (ahora: Date) => ({ planId: { not: null }, endedAt: { gt: desdeDe(ahora) } })

const reintento = (context: string) => ({ retries: 2, initialDelay: 1500, shouldRetry: shouldRetryDbConnectionError, context })

/**
 * Una pasada: el siguiente lote de negocios con un contrato local vivo o vencido hace poco, o con un contrato v2 terminado hace poco.
 * Nunca lanza por un negocio.
 */
export async function pasadaDelVigilante(ahora: Date = new Date()): Promise<ResultadoDelVigilante> {
  const despues = cursor ? { venueId: { gt: cursor } } : {}
  // Lecturas de entrada con reintento (`.claude/rules/cron-jobs.md`): puras, seguras de repetir en la estampida del minuto en punto.
  const locales = await retry(
    () =>
      prisma.contratoLocal.groupBy({
        by: ['venueId'],
        where: { ...relevantesDesde(ahora), ...despues },
        orderBy: { venueId: 'asc' },
        take: LOTE_DEL_VIGILANTE,
      }),
    reintento('vigilante-planes-libres.groupBy'),
  )
  // Ola r12 (C, Codex r10 #3): un contrato v2 sólo existe en un negocio con la marca (la pone su escritor); sin ninguno, ni se buscan.
  const conMarca = await retry(
    () => prisma.venue.findFirst({ where: { conContratosNuevos: true }, select: { id: true } }),
    reintento('vigilante-planes-libres.marca'),
  )
  const v2 = !conMarca
    ? []
    : await retry(
        () =>
          prisma.hybridContract.groupBy({
            by: ['venueId'],
            where: { ...v2TerminadosDesde(ahora), ...despues },
            orderBy: { venueId: 'asc' },
            take: LOTE_DEL_VIGILANTE,
          }),
        reintento('vigilante-planes-libres.groupBy-v2'),
      )
  // Las dos listas juntas, en orden y sin repetir: los primeros LOTE de la unión están entre los primeros LOTE de cada una.
  const grupos = [...new Set([...locales, ...v2].map(g => g.venueId))].sort().slice(0, LOTE_DEL_VIGILANTE)
  // Fin de la lista: la siguiente pasada vuelve a empezar.
  cursor = grupos.length === LOTE_DEL_VIGILANTE ? grupos[grupos.length - 1] : null
  const r: ResultadoDelVigilante = { revisados: grupos.length, recortados: 0, fallidos: 0 }
  for (const venueId of grupos) {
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

type Db = Prisma.TransactionClient

/**
 * ¿Perdió una cobertura hace menos de un día? Un contrato local (`endedAt` o el fin de su gracia) o un Básico (su renovación se cobra
 * ~1 h después de acabar: la misma espera que su barrido, D13). Se pregunta antes de los candados y otra vez bajo ellos (r6 #5).
 */
/**
 * ¿La selección de «Quién se queda» espera todavía el fin de su plan clásico? Mientras su fecha no llega la aplica ese fin, no el
 * vigilante; una vencida (r8 #4: p. ej. el Pro terminó con una cortesía sin límite vigente) la aplica el recorte de siempre.
 */
const esperaSuFecha = (p: { scheduledFor?: string } | null | undefined, ahora: Date) => {
  const fecha = Date.parse(p?.scheduledFor ?? '')
  return !!p && Number.isFinite(fecha) && fecha > ahora.getTime()
}

/**
 * `o.v2SinCerrar` (hz:e0fc2249:D3): también los contratos v2 que su barrido todavía no cierra, con la misma fecha de pérdida (el fin de
 * la gracia de su último periodo). El vigilante no lo usa: sólo mira los que ya cerraron.
 */
async function perdioCoberturaHaceMenosDeUnDia(db: Db, venueId: string, ahora: Date, o: { v2SinCerrar?: boolean } = {}): Promise<boolean> {
  const hace24h = new Date(ahora.getTime() - ESPERA_TRAS_PERDER_COBERTURA_MS)
  const contratos = await db.contratoLocal.findMany({
    where: { venueId, ...relevantesDesde(ahora) },
    select: { tipo: true, endsAt: true, endedAt: true },
    take: 50,
  })
  const reciente = (d: Date) => d > hace24h && d <= ahora
  if (contratos.some(c => reciente(coberturaPerdidaEn(c)))) return true
  // E7: un corte con tarjeta. Como un local: el fin de su gracia (último periodo + 3 días) o su `endedAt`, si terminó antes.
  const v2 = await db.hybridContract.findMany({
    where: o.v2SinCerrar
      ? { venueId, OR: [v2TerminadosDesde(ahora), { planId: { not: null }, endedAt: null }] }
      : { venueId, ...v2TerminadosDesde(ahora) },
    select: { stripeSubscriptionId: true, endedAt: true },
    take: 50,
  })
  if (v2.length) {
    const ultimos = await db.hybridPaymentPeriod.groupBy({
      by: ['stripeSubscriptionId'],
      where: { venueId, stripeSubscriptionId: { in: [...new Set(v2.map(c => c.stripeSubscriptionId))] } },
      _max: { endsAt: true },
    })
    const ultimo = new Map(ultimos.map(u => [u.stripeSubscriptionId, u._max.endsAt]))
    const perdida = (c: { stripeSubscriptionId: string; endedAt: Date | null }) => {
      const termino = ultimo.get(c.stripeSubscriptionId)
      const fin = termino ? masGracia(termino) : null
      return fin && (!c.endedAt || fin < c.endedAt) ? fin : (c.endedAt as Date)
    }
    if (v2.some(c => reciente(perdida(c)))) return true
  }
  const basico = await db.capabilityGrant.findFirst({
    where: { venueId, endsAt: { gt: hace24h, lte: ahora }, contract: { publication: { definition: BASIC_PLAN_DEFINITION_WHERE } } },
    select: { id: true },
  })
  return basico !== null
}

/** Los estados de una compra híbrida que ya no van a entregar nada (los mismos de `barreraDeCobrosEnCurso`). */
const COMPRA_SIN_ENTREGA_PENDIENTE = ['QUOTED', 'COMPLETED', 'EXPIRED', 'CANCELLED'] as const

/**
 * hz:e0fc2249:D3: el recorte cuando termina un plan clásico SIN Stripe (la prueba de Soporte vence, «Desactivar plan») o cuando lo
 * repasa la revisión de las 2:00: el de siempre (como Shopify, suspende a quien sobra al surtir efecto el cambio), con esperas que
 * siempre terminan, releídas bajo los candados del recorte. Una demo no (D8 parada 12). Todavía no, durante un día, si:
 * - se perdió una cobertura (Básico, contrato local o v2, también uno que su barrido aún no cierra): su renovación puede estar por
 *   confirmarse (r1 #2, r2 #2, r4 #4);
 * - empezó una compra híbrida que sigue en curso: su entrega ajusta al equipo con la elección de la dueña (r3, r4 #3). Una que lleva más
 *   de un día no frena: si después entrega un plan de pago, ese plan devuelve a las personas.
 * La revisión de las 2:00 mira 8 noches: más que cualquier espera. Cuántos apagó. Repetible.
 */
export async function recortarTrasPlanClasico(venueId: string): Promise<number> {
  const negocio = await prisma.venue.findUnique({ where: { id: venueId }, select: { status: true } })
  if (!negocio || DEMO_VENUE_STATUSES.includes(negocio.status)) return 0
  return executeSeatReconciliation(venueId, {
    noTodavia: async (tx, despues) => {
      if (await perdioCoberturaHaceMenosDeUnDia(tx, venueId, despues, { v2SinCerrar: true })) return true
      const compra = await tx.hybridPurchase.findFirst({
        where: {
          venueId,
          status: { notIn: [...COMPRA_SIN_ENTREGA_PENDIENTE] },
          createdAt: { gt: new Date(despues.getTime() - ESPERA_TRAS_PERDER_COBERTURA_MS) },
        },
        select: { id: true },
      })
      return compra !== null
    },
  })
}

/** El recorte de UN negocio: `true` si apagó a alguien. Idempotente. */
export async function vigilarNegocio(venueId: string, ahora: Date = new Date()): Promise<boolean> {
  // Sin candados primero (como develop): con una cobertura recién perdida, con «Quién se queda» esperando, sin tope o con el equipo
  // dentro, no se abre la transacción.
  const negocio = await prisma.venue.findUnique({ where: { id: venueId }, select: { status: true, pendingSeatReconciliation: true } })
  // Una demo no se recorta: su conversión confirma la prueba y el cambio de estado juntos, y después ajusta el equipo; si ese ajuste no
  // alcanzó a correr, el negocio ya no es demo y lo termina esta pasada (D8 parada 12).
  if (!negocio || DEMO_VENUE_STATUSES.includes(negocio.status)) return false
  const pendiente = negocio.pendingSeatReconciliation as { scheduledFor?: string } | null | undefined
  if ((await perdioCoberturaHaceMenosDeUnDia(prisma, venueId, ahora)) || esperaSuFecha(pendiente, ahora)) return false
  const cap = await topeDeUsuarios(venueId, ahora)
  if (cap === null) return false
  const [activos, pendientes] = await Promise.all([getActiveSeatCount(venueId), getPendingInvitationCount(venueId)])
  if (activos + pendientes <= cap) return false
  // El recorte de siempre (invitaciones FOR UPDATE → tope, relee el tope; aplica y borra una selección vencida salvo que mande otro
  // plan), con la misma pregunta otra vez bajo los candados y con el reloj de después (r6 #5, r9 #4). Nunca prende a nadie.
  const apagados = await executeSeatReconciliation(venueId, {
    noTodavia: async (tx, despues, laQueSeAplicaria) =>
      (await perdioCoberturaHaceMenosDeUnDia(tx, venueId, despues)) || esperaSuFecha(laQueSeAplicaria, despues),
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
