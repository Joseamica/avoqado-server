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
import { getActiveSeatCount, getPendingInvitationCount, topeDeUsuarios, topeYContrato } from '@/services/access/seatCap.service'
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
// Codex b2-s2 r6 #2: una elección de «Quitar tarjeta» de planes libres (`ligadaA`) no espera su fecha guardada: la espera es la de 24 h
// desde que el negocio de verdad perdió el plan (si el SUPERADMIN acortó su prepago, la fecha guardada se quedaría lejos).
const esperaSuFecha = (p: { scheduledFor?: string; ligadaA?: unknown } | null | undefined, ahora: Date) => {
  const fecha = Date.parse(p?.scheduledFor ?? '')
  return !!p && !p.ligadaA && Number.isFinite(fecha) && fecha > ahora.getTime()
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

/** El paso de una compra híbrida que dice que su entrega ya ajustó al equipo (`settleSeatsAfterHybridDelivery`). */
const PASO_EQUIPO_AJUSTADO = 'SEATS'
/** Cuánto se mira atrás una compra completada que no ajustó su equipo (más que eso ya no es de este cambio de plan). */
const COMPRA_RECIENTE_MS = 8 * DIA_MS
/** Desde cuántos días esperando la revisión de las 2:00 lo avisa como error, para que alguien lo mire. */
export const AVISO_DE_ESPERA_LARGA_MS = 3 * DIA_MS

export type EsperaDelEquipo =
  | 'COBERTURA_RECIENTE'
  | 'COMPRA_EN_CURSO'
  | 'COMPRA_SIN_EQUIPO_AJUSTADO'
  | 'CONTRATO_POR_CERRAR'
  | 'OTRO_PLAN_CONFIRMANDO'

/**
 * hz:e0fc2249:D3: la marca «falta revisar el equipo», en la MISMA transacción que apaga un plan clásico sin Stripe (prueba vencida,
 * «Desactivar plan»). Así un fallo o una caída después del apagado nunca deja al negocio sin recorte: la revisión de las 2:00 lo
 * repite hasta resolverlo, sin plazo que caduque.
 */
export async function marcarEquipoPorRevisar(tx: Prisma.TransactionClient, venueId: string, ahora: Date): Promise<void> {
  await tx.venue.update({ where: { id: venueId }, data: { revisarEquipoDesde: ahora } })
}

/** Borra la marca sólo si sigue siendo la que se leyó: una más nueva (otro apagado mientras tanto) se queda para la siguiente vuelta. */
const borrarMarca = (db: Db, venueId: string, marca: Date | null) =>
  marca ? db.venue.updateMany({ where: { id: venueId, revisarEquipoDesde: marca }, data: { revisarEquipoDesde: null } }) : null

/**
 * hz:e0fc2249:D3: el recorte tras apagarse un plan clásico sin Stripe, al momento y en la revisión de las 2:00. Es el de siempre (como
 * Shopify, suspende a quien sobra cuando el cambio surte efecto), con una regla releída bajo sus candados: mientras otro dueño del
 * tope todavía decide, espera y deja la marca; cuando no, recorta y borra la marca en la misma transacción. Espera si:
 * - se perdió una cobertura hace menos de un día (Básico, contrato local o v2, también uno que su barrido aún no cierra): su
 *   renovación puede estar por confirmarse (r1 #2, r2 #2, r4 #4);
 * - hay una compra híbrida en curso, de cualquier edad: su entrega ajusta al equipo con «Quién se queda» o su cancelación lo deja a
 *   esta revisión (r3, r5 #2 y #3);
 * - una compra se completó hace menos de 8 días sin ajustar su equipo (`SEATS`): su elección no se pisa (r4 #2, r5 #4);
 * - el tope cambió mientras se leía (una entrega que confirmó en ese momento, r6 #2), o un contrato v2 sin cerrar que ya no manda
 *   puede todavía entregar su renovación (r6 #3).
 * Una demo no se recorta (D8 parada 12) y su marca se borra. Repetible.
 */
export async function recortarTrasPlanClasico(venueId: string): Promise<{ apagados: number; espera: EsperaDelEquipo | null }> {
  const negocio = await prisma.venue.findUnique({ where: { id: venueId }, select: { status: true, revisarEquipoDesde: true } })
  // Sin marca no hay nada que revisar: sólo un plan prendido que se apagó la pone (Codex r7 #1: «Desactivar» sobre una fila ya apagada).
  if (!negocio?.revisarEquipoDesde) return { apagados: 0, espera: null }
  const marca = negocio.revisarEquipoDesde
  if (DEMO_VENUE_STATUSES.includes(negocio.status)) {
    await borrarMarca(prisma, venueId, marca)
    return { apagados: 0, espera: null }
  }
  let espera: EsperaDelEquipo | null = null
  let decidio = false
  const apagados = await executeSeatReconciliation(venueId, {
    noTodavia: async (tx, despues, _pendiente, aplica) => {
      decidio = true
      espera = await quienDecideTodavia(tx, venueId, despues, aplica)
      if (espera) return true
      await borrarMarca(tx, venueId, marca)
      return false
    },
  })
  // Sin llegar a la pregunta: sin tope (otro plan cubre o exento) ya está resuelto; con tope, el plan cambió entre dos lecturas del
  // recorte y lo repite la siguiente vuelta.
  if (!decidio) {
    if ((await topeDeUsuarios(venueId, new Date())) === null) await borrarMarca(prisma, venueId, marca)
    else espera = 'OTRO_PLAN_CONFIRMANDO'
  }
  return { apagados, espera }
}

async function quienDecideTodavia(
  tx: Prisma.TransactionClient,
  venueId: string,
  despues: Date,
  aplica: { tope: number; contratoId: string | null },
): Promise<EsperaDelEquipo | null> {
  if (await perdioCoberturaHaceMenosDeUnDia(tx, venueId, despues, { v2SinCerrar: true })) return 'COBERTURA_RECIENTE'
  const enCurso = await tx.hybridPurchase.findFirst({
    where: { venueId, status: { notIn: [...COMPRA_SIN_ENTREGA_PENDIENTE] } },
    select: { id: true },
  })
  if (enCurso) return 'COMPRA_EN_CURSO'
  const sinAjustar = await tx.hybridPurchase.findFirst({
    where: {
      venueId,
      status: 'COMPLETED',
      updatedAt: { gt: new Date(despues.getTime() - COMPRA_RECIENTE_MS) },
      operations: { none: { step: PASO_EQUIPO_AJUSTADO } },
    },
    select: { id: true },
  })
  if (sinAjustar) return 'COMPRA_SIN_EQUIPO_AJUSTADO'
  // Un contrato v2 sin cerrar que ya perdió su cobertura (último periodo + gracia): su barrido todavía puede entregar una renovación
  // pagada (Codex r6 #3, r7 #3). Uno sano no frena (r8 #1); el que manda está dentro de su gracia, así que nunca cuenta aquí.
  const sinCerrar = await tx.hybridContract.findMany({
    where: { venueId, planId: { not: null }, endedAt: null },
    select: { stripeSubscriptionId: true },
    take: 50,
  })
  if (sinCerrar.length) {
    const ultimos = await tx.hybridPaymentPeriod.groupBy({
      by: ['stripeSubscriptionId'],
      where: { venueId, stripeSubscriptionId: { in: [...new Set(sinCerrar.map(c => c.stripeSubscriptionId))] } },
      _max: { endsAt: true },
    })
    const ultimo = new Map(ultimos.map(u => [u.stripeSubscriptionId, u._max.endsAt]))
    if (
      sinCerrar.some(c => {
        const fin = ultimo.get(c.stripeSubscriptionId)
        return !fin || masGracia(fin) <= despues
      })
    )
      return 'CONTRATO_POR_CERRAR'
  }
  // Al último, el tope y su contrato otra vez (Codex r6 #2, r7 #2, r9 #1): una entrega que confirmó mientras se leía todo lo de arriba
  // ya se ve aquí. Si cambió el número o quién lo da, esta vuelta no recorta con lo de antes; la siguiente lee lo nuevo.
  const { cap, nuevo } = await topeYContrato(venueId, tx, despues)
  return cap !== aplica.tope || (nuevo?.contratoId ?? null) !== aplica.contratoId ? 'OTRO_PLAN_CONFIRMANDO' : null
}

const PAGINA_DE_PENDIENTES = 200
/** Tope de seguridad por noche (20,000 negocios): al llegar se avisa cuántos quedan; las marcas siguen ahí para la noche siguiente. */
const PAGINAS_DE_PENDIENTES = 100

/**
 * hz:e0fc2249:D3, la revisión de las 2:00: cada negocio con la marca «falta revisar el equipo», hasta resolverlo (sin plazo que
 * caduque). Uno que lleva más de 3 días esperando se avisa como error, con el motivo, para que alguien lo mire. Nunca lanza por un
 * negocio.
 */
export async function revisarEquiposPendientes(
  ahora: Date = new Date(),
): Promise<{ revisados: number; resueltos: number; esperando: number; fallidos: number }> {
  const totales = { revisados: 0, resueltos: 0, esperando: 0, fallidos: 0 }
  let desde: string | undefined
  for (let pagina = 0; pagina < PAGINAS_DE_PENDIENTES; pagina++) {
    const filas = await retry(
      () =>
        prisma.venue.findMany({
          where: { revisarEquipoDesde: { not: null }, ...(desde ? { id: { gt: desde } } : {}) },
          select: { id: true, revisarEquipoDesde: true },
          orderBy: { id: 'asc' },
          take: PAGINA_DE_PENDIENTES,
        }),
      reintento('vigilante.equiposPendientes'),
    )
    for (const fila of filas) {
      totales.revisados++
      try {
        const { espera } = await recortarTrasPlanClasico(fila.id)
        if (!espera) {
          totales.resueltos++
          continue
        }
        totales.esperando++
        if (fila.revisarEquipoDesde && ahora.getTime() - fila.revisarEquipoDesde.getTime() > AVISO_DE_ESPERA_LARGA_MS)
          logger.error('🪑 Equipo por revisar: lleva más de 3 días esperando a que otro cambio de plan termine; revísalo', {
            venueId: fila.id,
            espera,
            desde: fila.revisarEquipoDesde,
          })
      } catch (error) {
        totales.fallidos++
        logger.error('🪑 Equipo por revisar: el recorte falló; se repite la noche siguiente', {
          venueId: fila.id,
          error: error instanceof Error ? error.message : 'Unknown error',
        })
      }
    }
    if (filas.length < PAGINA_DE_PENDIENTES) return totales
    desde = filas[filas.length - 1].id
  }
  const faltan = await prisma.venue.count({ where: { revisarEquipoDesde: { not: null }, ...(desde ? { id: { gt: desde } } : {}) } })
  logger.warn('🪑 Equipo por revisar: se llegó al tope de la pasada; el resto, la noche siguiente', { ...totales, faltan })
  return totales
}

/** El recorte de UN negocio: `true` si apagó a alguien. Idempotente. */
export async function vigilarNegocio(venueId: string, ahora: Date = new Date()): Promise<boolean> {
  // Sin candados primero (como develop): con una cobertura recién perdida, con «Quién se queda» esperando, sin tope o con el equipo
  // dentro, no se abre la transacción.
  const negocio = await prisma.venue.findUnique({ where: { id: venueId }, select: { status: true, pendingSeatReconciliation: true } })
  // Una demo no se recorta: su conversión confirma la prueba y el cambio de estado juntos, y después ajusta el equipo; si ese ajuste no
  // alcanzó a correr, el negocio ya no es demo y lo termina esta pasada (D8 parada 12).
  if (!negocio || DEMO_VENUE_STATUSES.includes(negocio.status)) return false
  const pendiente = negocio.pendingSeatReconciliation as { scheduledFor?: string; ligadaA?: unknown } | null | undefined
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
