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
 * - Si la lectura del lote se pasó de un tope o no pudo leer una versión, la página se relee negocio por negocio; si un negocio sigue
 *   incompleto, no se repara (un resultado incompleto jamás baja a Gratis): se registra y lo intenta la siguiente pasada. Lo mismo un
 *   negocio con un contrato vivo cuya versión falta o no se puede interpretar (Codex b1d r10 #2): sin releer, porque saldría igual.
 * - Repara en una transacción corta con los candados del plan SIN esperar, el reloj leído después de tomarlos y el ganador leído otra
 *   vez: si el plan cambió mientras tanto, se escribe lo de ahora (o nada, si la copia ya quedó bien). Candado ocupado: se registra y lo
 *   intenta la siguiente pasada, sin frenar a los demás.
 * - Sólo escribe la copia: nunca termina contratos, cancela, recorta equipo, audita una baja, registra `AvisoDelPlan` ni manda correos.
 *   El «pasó a Gratis» y su auditoría los decide el corte del barrido, nunca una diferencia de `planTier`.
 *
 * Con cero negocios marcados, la pasada es una consulta vacía sobre el índice parcial de la marca (migración 20261218100000).
 * ponytail: sin presupuesto de tiempo por pasada (visita a todos, como se prometió); medir que una vuelta cabe en 5 min a 100× es de B4.
 */
import logger from '@/config/logger'
import prisma from '@/utils/prismaClient'
import { retry, shouldRetryDbConnectionError } from '@/utils/retry'
import type { PlanTier } from '@prisma/client'
import { resolverLoteCompleto, tierDeLasAppsViejas, TIMEOUT_CON_ESPERA_DEL_CANDADO_MS, tomarCandadosDelPlan } from './planQueManda'

export const LOTE_DEL_CONCILIADOR = 100

export type MotivoPendiente = 'CANDADO' | 'LECTURA_INCOMPLETA' | 'ERROR'

export interface ResultadoDelConciliador {
  revisados: number
  reparados: string[]
  pendientes: { venueId: string; motivo: MotivoPendiente }[]
}

/** Una pasada completa: todas las páginas de negocios con la marca. Un negocio que falla no detiene a los demás. */
export async function conciliarTiers(ahora: Date = new Date(), o: { lote?: number } = {}): Promise<ResultadoDelConciliador> {
  const lote = o.lote ?? LOTE_DEL_CONCILIADOR
  const r: ResultadoDelConciliador = { revisados: 0, reparados: [], pendientes: [] }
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
    for (const { venueId, debe } of await diferenciasDe(pagina, ahora, r)) {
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
 * Compara sin escribir: los negocios cuya copia no es la del plan que manda. Con la lectura del lote incompleta, relee la página negocio
 * por negocio; el que sigue incompleto se queda pendiente.
 */
async function diferenciasDe(
  pagina: { id: string; planTier: PlanTier | null }[],
  ahora: Date,
  r: ResultadoDelConciliador,
): Promise<{ venueId: string; debe: PlanTier }[]> {
  if (!pagina.length) return []
  const lote = await resolverLoteCompleto(
    pagina.map(v => v.id),
    ahora,
  )
  const diferencias: { venueId: string; debe: PlanTier }[] = []
  for (const v of pagina) {
    let plan = legible(lote, v.id) ? lote.planes.get(v.id) : undefined
    if (!plan) {
      const solo = lote.completa ? lote : await resolverLoteCompleto([v.id], ahora)
      if (!legible(solo, v.id)) {
        r.pendientes.push({ venueId: v.id, motivo: 'LECTURA_INCOMPLETA' })
        continue
      }
      plan = solo.planes.get(v.id)
    }
    const debe = plan && tierDeLasAppsViejas(plan)
    if (debe && debe !== v.planTier) diferencias.push({ venueId: v.id, debe })
  }
  return diferencias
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
