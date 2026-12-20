/**
 * Ola r3 #10 (coherencia r2 #6): la ÚNICA regla de «a qué plan le conviene subir» del tope de usuarios y de los candados del MCP.
 *
 * Es el primer plan, por rango y nunca el gratis, que cumple `sirve` tal como la compra se lo vendería a ESTE negocio (`cotizarPlan`):
 * - del plan del que es titular, la versión de su contrato o de lo que autorizó pagar (`ofertaDeLaTitular` sobre el estado común,
 *   leído una vez), aunque la vigente lo haya cambiado o retirado.
 *   Así nunca se le recomienda su mismo plan si comprarlo no le cambia nada;
 * - de cualquier otro, la vigente y sólo si está EN_VENTA.
 * Nunca lanza: si no se puede leer lo suyo, decide la vigente, como antes de esta regla (con un aviso).
 */
import logger from '@/config/logger'
import prisma from '@/utils/prismaClient'
import { ofertaPorNumero, type OfertaVigente } from '@/services/billing/planOffer'
import { aV2, planDe, type PlanDeLaVersion } from '@/services/billing/planOfferV2'
import { estadoDelPlan } from './planQueManda'

/**
 * Cada plan pagado (por rango, nunca el gratis) tal como la compra se lo vendería a ESTE negocio, resuelto cuando se pide. Lee el estado
 * común UNA vez.
 */
async function comoSeLeVende(vigente: OfertaVigente, venueId: string) {
  const planes = aV2(vigente.definition)
    .planes.filter(p => p.rango > 0)
    .sort((a, b) => a.rango - b.rango)
  const ahora = new Date()
  // Import diferido: la cotización trae la compra híbrida, y el tope de usuarios no debe cargarla al arrancar.
  const { ofertaDeLaTitular } = await import('./pagoManual/cotizacion')
  // Ola E r4: el estado común se lee UNA vez (lo que usa y lo que paga); cada plan se resuelve sobre él. Si no se puede leer, la vigente.
  const estado = await estadoDelPlan(venueId, ahora).catch(error => {
    logger.warn('primerPlanQueLeSirve: no se pudo leer el plan del negocio; decide la vigente', {
      venueId,
      error: error instanceof Error ? error.message : String(error),
    })
    return null
  })
  const resolver = async (p: PlanDeLaVersion): Promise<PlanDeLaVersion | undefined> => {
    try {
      const numero = estado ? await ofertaDeLaTitular(prisma, venueId, p.id, ahora, estado) : null
      if (numero === null) return p.estado === 'EN_VENTA' ? p : undefined
      return numero === vigente.number ? p : planDe(aV2((await ofertaPorNumero(numero)).definition), p.id)
    } catch (error) {
      logger.warn('primerPlanQueLeSirve: no se pudo leer la versión de la titular; decide la vigente', {
        venueId,
        planId: p.id,
        error: error instanceof Error ? error.message : String(error),
      })
      return p.estado === 'EN_VENTA' ? p : undefined
    }
  }
  return { planes, resolver }
}

export async function primerPlanQueLeSirve(
  vigente: OfertaVigente,
  venueId: string,
  sirve: (plan: PlanDeLaVersion) => boolean,
): Promise<PlanDeLaVersion | null> {
  const { planes, resolver } = await comoSeLeVende(vigente, venueId)
  for (const p of planes) {
    const plan = await resolver(p)
    if (plan && sirve(plan)) return plan
  }
  return null
}

/**
 * Ola r5 (E, coherencia r3 #4): la escalera completa como se le vende a ESTE negocio, para quien decide muchas funciones a la vez (los
 * candados de `data.plan`): `primerPlanQueLeSirve` de cada función es el primero de esta lista que la trae.
 */
export async function planesComoSeLeVenden(vigente: OfertaVigente, venueId: string): Promise<PlanDeLaVersion[]> {
  const { planes, resolver } = await comoSeLeVende(vigente, venueId)
  const vendidos: PlanDeLaVersion[] = []
  for (const p of planes) {
    const plan = await resolver(p)
    if (plan) vendidos.push(plan)
  }
  return vendidos
}
