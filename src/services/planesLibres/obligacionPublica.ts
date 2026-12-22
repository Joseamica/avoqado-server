/**
 * B4 · T2a (planes libres): la forma PÚBLICA de lo que una sucursal autorizó pagar (`ObligacionDeCobro`), para el SUPERADMIN y el MCP.
 * Lista explícita de campos: nunca el id de Stripe, el apunte ni la tarjeta. El importe va en PESOS con IVA (o `null` si no se sabe);
 * las fechas, en ISO. El nombre del plan sale de una lectura aparte que nunca toca el dinero: si falla, el `planId` (Codex b4 r2 H6).
 */
import logger from '@/config/logger'
import prisma from '@/utils/prismaClient'
import { vigenteV2ParaMostrar } from '@/services/billing/nombresDeLosPlanes'
import { leerDefinicionGuardada } from '@/services/billing/planOffer'
import { aV2, baseTierDelPlan, planDe } from '@/services/billing/planOfferV2'
import type { ObligacionDeCobro, PlanQueManda } from './planQueManda'

export interface ObligacionPublica {
  tipo: ObligacionDeCobro['tipo']
  planId: string
  planName: string
  /** Pesos con IVA; `null` si la versión de su contrato no se puede leer. */
  importe: number | null
  intervalo: ObligacionDeCobro['intervalo']
  estado: ObligacionDeCobro['estado']
  seCobraEl: string | null
  hasta: string | null
}

/** Pura: de la obligación y su nombre, la forma pública. Sólo estos campos salen. */
export function obligacionPublica(ob: ObligacionDeCobro, planName: string): ObligacionPublica {
  return {
    tipo: ob.tipo,
    planId: ob.planId,
    planName,
    importe: ob.importeCents === null ? null : Math.round(ob.importeCents) / 100,
    intervalo: ob.intervalo,
    estado: ob.estado,
    seCobraEl: ob.seCobraEl ? ob.seCobraEl.toISOString() : null,
    hasta: ob.hasta ? ob.hasta.toISOString() : null,
  }
}

type DeUnNegocio = { ob: ObligacionDeCobro; manda: Pick<PlanQueManda, 'contratoId' | 'planName'> }

/** El nivel de un plan para clasificarlo: `OTRO` no llega a Pro (Gratis, Básico y los que vengan). */
export type NivelDelPlan = 'PRO' | 'PREMIUM' | 'OTRO'
export const nivelDe = (baseTier: PlanQueManda['baseTier']): NivelDelPlan => (baseTier === 'FREE' ? 'OTRO' : baseTier)

/**
 * El nombre y el nivel de las obligaciones de varios negocios, en lote (una lectura de la oferta vigente y UNA de las versiones
 * históricas de los apuntes). El nombre, el de su contrato si es el que manda; el de la versión que vio la dueña (apunte); el de hoy; el
 * `planId`. El nivel, sólo el de su versión (o el de hoy, si no nombra versión), nunca el del plan que manda; `null` si no se pudo leer.
 * Nunca lanza.
 */
export async function nombresDeLasObligaciones(
  porNegocio: Map<string, DeUnNegocio>,
): Promise<Map<string, { nombre: string; nivel: NivelDelPlan | null }>> {
  const numeros = [...new Set([...porNegocio.values()].flatMap(({ ob }) => (ob.ofertaNumero ? [ob.ofertaNumero] : [])))]
  const deHoy = await vigenteV2ParaMostrar().catch(() => null)
  const historicas = new Map<number, ReturnType<typeof aV2>>()
  if (numeros.length) {
    try {
      const filas = await prisma.planOfferVersion.findMany({
        where: { number: { in: numeros }, status: { in: ['PUBLISHED', 'SUPERSEDED'] } },
        select: { number: true, definition: true },
        take: numeros.length,
      })
      for (const f of filas) {
        const leida = leerDefinicionGuardada(f.definition)
        if (f.number !== null && leida.ok) historicas.set(f.number, aV2(leida.definicion))
      }
    } catch (error) {
      logger.warn('obligacionPublica: sin los nombres históricos; salen con el de hoy', {
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
  const hoy = deHoy ? aV2(deHoy.definition) : null
  return new Map(
    [...porNegocio].map(([venueId, { ob, manda }]) => {
      // Codex código r1 #10 y #4 (ronda 2): con una versión conocida (`ofertaNumero`) sólo vale ESA versión, la que la dueña autorizó; si no
      // se pudo leer, el `planId`: el nombre de hoy (también `manda.planName`, que sale de la vigente) puede ser otro. Sólo sin versión
      // (null) vale el de hoy.
      const version = ob.ofertaNumero ? historicas.get(ob.ofertaNumero) : hoy
      const plan = version && planDe(version, ob.planId)
      const deSuContrato = !ob.ofertaNumero && manda.contratoId === ob.id ? manda.planName : null
      return [
        venueId,
        {
          nombre: deSuContrato ?? plan?.displayName ?? ob.planId,
          nivel: version && plan ? nivelDe(baseTierDelPlan(plan, version.planes)) : null,
        },
      ]
    }),
  )
}

/** El nombre de hoy de un plan (para listas de contratos); nunca lanza: sin la oferta, el `planId`. */
export async function nombreDePlanDeHoy(): Promise<(planId: string) => string> {
  const hoy = await vigenteV2ParaMostrar()
    .then(v => (v ? aV2(v.definition) : null))
    .catch(() => null)
  return planId => (hoy && planDe(hoy, planId)?.displayName) || planId
}
