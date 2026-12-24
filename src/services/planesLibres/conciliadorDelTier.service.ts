/**
 * Planes libres D, ola 9 (dirección de Astra tras la Codex b1d r9): el conciliador del tier. `Venue.planTier` (lo que leen las apps
 * viejas, los anuncios por plan y el reporte semanal) es una copia de lo que dice `planQueManda`. Cerrarla escritor por escritor no
 * terminaba (siempre aparecía otro: el alta, la cancelación automática…) y el plan también cambia sin que nadie escriba (llega la hora en
 * que termina una cobertura clásica). Esta pasada es la garantía: cada 5 min recorre TODOS los negocios con contratos nuevos (también
 * los que terminaron su último contrato local hace meses), por páginas de 100 en orden de `id`, compara la copia con el plan que manda y
 * repara SÓLO las diferencias.
 *
 * - Lee cada página por lotes con los cuatro resultados (LOCAL, HIBRIDO, CLASICO, NINGUNO): nunca con `contratosNuevosQueMandan`, que
 *   deja fuera a quien manda el clásico (se leería como Gratis).
 * - Un negocio que la lectura del lote no pudo decidir (se pasó de un tope, la versión de un contrato vivo falta o no se puede interpretar:
 *   Codex b1d r10 #2) se relee, junto con los demás así de su página; si sigue incompleto, no se repara (un resultado incompleto jamás baja
 *   a Gratis): se registra y lo intenta la siguiente pasada. Si lo que no contesta es la base, la pasada entera termina ahí.
 * - Repara en una transacción corta con los candados del plan SIN esperar, el reloj leído después de tomarlos y el ganador leído otra
 *   vez: si el plan cambió mientras tanto, se escribe lo de ahora (o nada, si la copia ya quedó bien). Candado ocupado: se registra y lo
 *   intenta la siguiente pasada, sin frenar a los demás.
 * - Sólo escribe la copia: nunca termina contratos, cancela, recorta equipo, audita una baja, registra `AvisoDelPlan` ni manda correos.
 *   El «pasó a Gratis» y su auditoría los decide el corte del barrido, nunca una diferencia de `planTier`.
 *
 * Cada página se lee en UN instante (`leerPagina`, Codex P5 r4 #1): con la hora del inicio de la pasada, o en consultas sueltas, quien
 * cambiaba de contrato a media lectura salía sin el viejo y sin el nuevo, o sea «Gratis» sin haber dejado de pagar.
 *
 * B4 (P5 T1): con la misma lectura de cada página (el estado común, `estadosDelPlanPorLote`) escribe además `FotoDelPlan`, y es su ÚNICO
 * escritor. Ningún escritor de contratos la toca: lo que cambió se ve en la siguiente pasada, y lo que nadie volvió a leer se vence
 * (`VIGENCIA_DE_LA_FOTO_MS`).
 *
 * Con cero negocios marcados, la pasada es una consulta vacía sobre el índice parcial de la marca (migración 20261218100000).
 * ponytail: sin presupuesto de tiempo por pasada (visita a todos, como se prometió); medir que una vuelta cabe en 5 min a 100× es de B4.
 */
import logger from '@/config/logger'
import { ServiceUnavailableError } from '@/errors/AppError'
import prisma from '@/utils/prismaClient'
import { retry, shouldRetryDbConnectionError } from '@/utils/retry'
import { isDatabaseUnavailableError } from '@/utils/serializableRetry'
import { utcTs } from '@/utils/sqlDates'
import { Prisma, type PlanTier } from '@prisma/client'
import { FOTO_ILEGIBLE, fotoDe, type Foto } from './fotoDelPlan'
import { nombresDeLasObligaciones } from './obligacionPublica'
import {
  estadosDelPlanPorLote,
  resolverLoteCompleto,
  tierDeLasAppsViejas,
  TIMEOUT_CON_ESPERA_DEL_CANDADO_MS,
  tomarCandadosDelPlan,
} from './planQueManda'

export const LOTE_DEL_CONCILIADOR = 100

type LoteLeido = Awaited<ReturnType<typeof estadosDelPlanPorLote>>

export type MotivoPendiente = 'CANDADO' | 'LECTURA_INCOMPLETA' | 'ERROR'

export interface ResultadoDelConciliador {
  revisados: number
  reparados: string[]
  pendientes: { venueId: string; motivo: MotivoPendiente }[]
  /** Negocios cuya foto no se pudo escribir en esta pasada: quien la corre para leer las fotos de AHORA no puede confiar en ellas. */
  fotosSinGuardar: number
}

/**
 * Una pasada completa: todas las páginas de negocios con la marca. Un negocio que falla no detiene a los demás. Sin `reloj`, cada página
 * se decide con la hora en que se leyó; con él (las pruebas), todas con ésa.
 */
export async function conciliarTiers(reloj?: Date, o: { lote?: number } = {}): Promise<ResultadoDelConciliador> {
  const lote = o.lote ?? LOTE_DEL_CONCILIADOR
  const r: ResultadoDelConciliador = { revisados: 0, reparados: [], pendientes: [], fotosSinGuardar: 0 }
  let despuesDe: string | null = null
  for (;;) {
    // Lectura de entrada con reintento (`.claude/rules/cron-jobs.md`): pura, segura de repetir.
    const pagina = await retry(
      () =>
        prisma.venue.findMany({
          where: { conContratosNuevos: true, ...(despuesDe ? { id: { gt: despuesDe } } : {}) },
          select: { id: true, planTier: true },
          orderBy: { id: 'asc' },
          take: lote,
        }),
      { retries: 2, initialDelay: 1500, shouldRetry: shouldRetryDbConnectionError, context: 'conciliador-del-tier.findMany' },
    )
    r.revisados += pagina.length
    if (!pagina.length) break
    const { leido, ahora } = await leerPagina(
      pagina.map(v => v.id),
      reloj,
    )
    await guardarFotos(leido, ahora, r)
    for (const { venueId, debe } of await diferenciasDe(pagina, leido, ahora, r)) {
      try {
        const reparado = await repararTier(venueId)
        if (reparado === 'REPARADO') r.reparados.push(venueId)
        else if (reparado !== 'IGUAL') r.pendientes.push({ venueId, motivo: reparado })
      } catch (error) {
        r.pendientes.push({ venueId, motivo: 'ERROR' })
        logger.error('Conciliador del tier: no se pudo reparar (la siguiente pasada lo repite)', { venueId, debe, error })
      }
    }
    if (pagina.length < lote) break
    despuesDe = pagina[pagina.length - 1].id
  }
  if (r.reparados.length) logger.warn('Conciliador del tier: copias del plan corregidas', { reparados: r.reparados })
  if (r.pendientes.length) logger.error('🚨 Conciliador del tier: diferencias sin reparar en esta pasada', { pendientes: r.pendientes })
  return r
}

/**
 * La misma pasada, para quien va a decidir AHORA a quién le escribe por su plan. Si no se pudo leer o quedó una foto sin guardar, 503:
 * no se decide con fotos viejas. Un negocio que quedó pendiente no la detiene (su foto dice «por confirmar» o ya quedó al día).
 */
export async function ponerAlDiaLasFotos(): Promise<void> {
  const r = await conciliarTiers().catch(error => {
    logger.error('Fotos del plan: no se pudieron poner al día antes de decidir', { error })
    return null
  })
  if (!r || r.fotosSinGuardar > 0)
    throw new ServiceUnavailableError('No pudimos revisar el plan de cada negocio. Intenta de nuevo en un momento.', 'PLANES_SIN_REVISAR')
}

/**
 * El plan de cada negocio de la página, de una sola foto de la base, y la hora con que se decidió. La hora se toma DESPUÉS de fijar la
 * foto (en REPEATABLE READ la fija la primera consulta, no el BEGIN): así todo contrato que la página ve ya había empezado.
 *
 * Si la transacción falla, la página se lee sin ella y con la hora de ese momento: un error de Postgres deja inservible la transacción
 * entera, y partir el lote para aislar al negocio que truena sólo sirve con consultas sueltas. Si lo que no contesta es la base, esa
 * segunda lectura lanza y la pasada termina, como siempre.
 */
async function leerPagina(venueIds: string[], reloj?: Date): Promise<{ leido: LoteLeido; ahora: Date }> {
  const leer = async (db?: Prisma.TransactionClient) => {
    const ahora = reloj ?? new Date()
    return { leido: await estadosDelPlanPorLote(venueIds, ahora, db), ahora }
  }
  try {
    return await prisma.$transaction(
      async tx => {
        await tx.$queryRaw`SELECT 1 FROM "Venue" LIMIT 1`
        return leer(tx)
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 15_000 },
    )
  } catch (error) {
    logger.warn('Conciliador del tier: la página no se pudo leer en una sola foto de la base; se lee sin transacción', {
      negocios: venueIds.length,
      error: error instanceof Error ? error.message : String(error),
    })
    return leer()
  }
}

/** Las columnas de {@link Foto} con su tipo en Postgres: la lista de lo que se escribe, una sola vez. */
const COLUMNAS: Record<keyof Foto, 'text' | 'boolean' | 'integer'> = {
  legible: 'boolean',
  nivel: 'text',
  planId: 'text',
  nombre: 'text',
  condicion: 'text',
  yaPago: 'boolean',
  cobroTipo: 'text',
  cobroPlanId: 'text',
  cobroNombre: 'text',
  cobroNivel: 'text',
  cobroIntervalo: 'text',
  cobroCents: 'integer',
  cobroEstado: 'text',
}
const enCadaColumna = (f: (columna: string, tipo: string) => string) =>
  Prisma.raw(
    Object.entries(COLUMNAS)
      .map(([columna, tipo]) => f(columna, tipo))
      .join(', '),
  )

/**
 * La foto de toda la página en UNA instrucción. Sólo avanza: si dos pasadas se cruzan, la que leyó antes no pisa a la que leyó después
 * (y toman las filas en el mismo orden, para no trabarse entre sí). Se cruza con `Venue` por si borraron un negocio a media pasada. Si
 * falla no lanza, porque la reparación del tier no depende de ella: lo cuenta en `fotosSinGuardar`, y una foto que nadie renueva se
 * vence sola.
 */
async function guardarFotos({ estados, ilegibles }: LoteLeido, leidaEn: Date, r: ResultadoDelConciliador): Promise<void> {
  if (!estados.size && !ilegibles.size) return
  try {
    const delCobro = await nombresDeLasObligaciones(
      new Map([...estados].flatMap(([id, { manda, obligacion }]) => (obligacion ? [[id, { ob: obligacion, manda }] as const] : []))),
    )
    const fotos = [
      ...[...estados].map(([venueId, estado]) => ({ venueId, ...fotoDe(estado, delCobro.get(venueId), leidaEn) })),
      ...[...ilegibles].map(venueId => ({ venueId, ...FOTO_ILEGIBLE })),
    ]
    await prisma.$executeRaw`
      INSERT INTO "FotoDelPlan" ("venueId", "leidaEn", ${enCadaColumna(c => `"${c}"`)})
      SELECT f."venueId", ${utcTs(leidaEn)}, ${enCadaColumna(c => `f."${c}"`)}
      FROM jsonb_to_recordset(${JSON.stringify(fotos)}::jsonb) AS f("venueId" text, ${enCadaColumna((c, tipo) => `"${c}" ${tipo}`)})
      JOIN "Venue" v ON v."id" = f."venueId"
      ORDER BY f."venueId"
      ON CONFLICT ("venueId") DO UPDATE SET "leidaEn" = EXCLUDED."leidaEn", ${enCadaColumna(c => `"${c}" = EXCLUDED."${c}"`)}
      WHERE "FotoDelPlan"."leidaEn" < EXCLUDED."leidaEn"`
  } catch (error) {
    r.fotosSinGuardar += estados.size + ilegibles.size
    logger.error('🚨 Conciliador del tier: no se guardó la foto del plan de una página (la siguiente pasada la repite)', {
      negocios: estados.size + ilegibles.size,
      error,
    })
  }
}

/**
 * Compara sin escribir: los negocios cuya copia no es la del plan que manda. Los ilegibles del estado común se releen preguntando
 * únicamente qué plan manda (puede fallarles el cobro, o un contrato que todavía no empieza, y eso no decide el tier): todos los de la
 * página en UN lote, porque una versión rota deja ilegibles a todos los suyos a la vez, y uno por uno sólo si ese lote no quedó completo.
 * El que sigue incompleto, o cuya relectura truena, se queda pendiente.
 */
async function diferenciasDe(
  pagina: { id: string; planTier: PlanTier | null }[],
  leido: LoteLeido,
  ahora: Date,
  r: ResultadoDelConciliador,
): Promise<{ venueId: string; debe: PlanTier }[]> {
  const diferencias: { venueId: string; debe: PlanTier }[] = []
  const ilegibles = pagina.filter(v => !leido.estados.has(v.id)).map(v => v.id)
  const juntos = ilegibles.length ? await releer(ilegibles, ahora) : null
  for (const v of pagina) {
    let plan = leido.estados.get(v.id)?.manda
    if (!plan) {
      const solo = juntos?.completa ? juntos : await releer([v.id], ahora)
      if (!solo || !legible(solo, v.id)) {
        r.pendientes.push({ venueId: v.id, motivo: solo ? 'LECTURA_INCOMPLETA' : 'ERROR' })
        continue
      }
      plan = solo.planes.get(v.id)
    }
    const debe = plan && tierDeLasAppsViejas(plan)
    if (debe && debe !== v.planTier) diferencias.push({ venueId: v.id, debe })
  }
  return diferencias
}

/** Qué plan manda en estos negocios, o `null` si la lectura tronó. Si lo que no contesta es la base, lanza: la pasada termina ahí. */
async function releer(venueIds: string[], ahora: Date) {
  try {
    return await resolverLoteCompleto(venueIds, ahora)
  } catch (error) {
    if (isDatabaseUnavailableError(error)) throw error
    logger.error('Conciliador del tier: una relectura tronó', { negocios: venueIds.length, venueIds: venueIds.slice(0, 5), error })
    return null
  }
}

/** El plan de ese negocio se puede usar para reparar: la lectura quedó completa y ninguno de sus contratos vivos es ilegible. */
const legible = (r: { completa: boolean; ilegibles: Set<string> }, venueId: string) => r.completa && !r.ilegibles.has(venueId)

/** UNA reparación: candados sin esperar, reloj después, el ganador otra vez y sólo la copia (si sigue distinta y el negocio marcado). */
async function repararTier(venueId: string): Promise<'REPARADO' | 'IGUAL' | 'CANDADO' | 'LECTURA_INCOMPLETA'> {
  return prisma.$transaction(
    async tx => {
      if (!(await tomarCandadosDelPlan(tx, venueId, { esperar: false }))) return 'CANDADO' as const
      const reloj = new Date()
      const leido = await resolverLoteCompleto([venueId], reloj, tx)
      const plan = leido.planes.get(venueId)
      if (!legible(leido, venueId) || !plan) return 'LECTURA_INCOMPLETA' as const
      const debe = tierDeLasAppsViejas(plan)
      const { count } = await tx.venue.updateMany({
        where: { id: venueId, conContratosNuevos: true, OR: [{ planTier: null }, { planTier: { not: debe } }] },
        data: { planTier: debe },
      })
      return count ? ('REPARADO' as const) : ('IGUAL' as const)
    },
    { timeout: TIMEOUT_CON_ESPERA_DEL_CANDADO_MS },
  )
}
