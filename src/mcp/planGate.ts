import { venueHasFeatureAccess } from '@/services/access/basePlan.service'
import logger from '@/config/logger'
import { CODIGOS_EDITABLES, planMinimoDe } from '@/services/access/repartoDePlanes'
import { repartoDeLaVigente } from '@/services/access/repartosDeLaOferta'
import { nombresDeLosPlanes, vigenteV2ParaMostrar } from '@/services/billing/nombresDeLosPlanes'
import { aV2 } from '@/services/billing/planOfferV2'

/** Un plan de la oferta vigente que trae una función: su id, el nombre con que se vende y si es el gratis (rango 0). */
export interface PlanQueLaTrae {
  id: string
  nombre: string
  gratis: boolean
}

/**
 * El plan más bajo que trae `code` en la oferta VIGENTE: `undefined` si no se sabe (un código que el editor no mueve, o la vigente
 * no se pudo leer: nunca tumba la llamada de un cliente) y `null` si ningún plan lo trae.
 *
 * Planes libres A8, la ÚNICA regla de «qué plan la trae»: con una vigente v2 es el de menor `rango` entre los EN_VENTA cuyas funciones
 * incluyen el código (un OCULTO o RETIRADO nunca se nombra); con la v1 (o sin versión del editor), el reparto Gratis/Pro/Premium de hoy.
 */
export async function planQueLaTrae(code: string): Promise<PlanQueLaTrae | null | undefined> {
  if (!CODIGOS_EDITABLES.includes(code)) return undefined
  try {
    const v2 = await vigenteV2ParaMostrar()
    if (v2) {
      const plan = aV2(v2.definition)
        .planes.filter(p => p.estado === 'EN_VENTA' && p.features.includes(code))
        .sort((a, b) => a.rango - b.rango)[0]
      return plan ? { id: plan.id, nombre: plan.displayName, gratis: plan.rango === 0 } : null
    }
    const tier = planMinimoDe(await repartoDeLaVigente(), code)
    if (tier === null) return null
    return { id: tier, nombre: (await nombresDeLosPlanes())[tier], gratis: tier === 'FREE' }
  } catch (error) {
    logger.warn('planQueLaTrae: no se pudo leer la oferta; el texto no nombra un plan', {
      error: error instanceof Error ? error.message : String(error),
    })
    return undefined
  }
}

/**
 * Los textos «Premium» / «Pro» fijos de los candados (menú, delivery): con una vigente v2 dicen el plan que la trae (`planQueLaTrae`);
 * con la v1, sin versión del editor, o si no se sabe, `deHoy` literal. Nunca lanza. Los CÓDIGOS de error no pasan por aquí.
 */
export async function nombreDelPlanParaTexto(code: string, deHoy: string): Promise<string> {
  try {
    if (!(await vigenteV2ParaMostrar())) return deHoy
    const plan = await planQueLaTrae(code)
    // Si la trae el plan gratis, «requiere el plan Gratis» no tiene sentido: queda el texto de hoy.
    if (plan?.gratis) return deHoy
    return plan?.nombre ?? deHoy
  } catch {
    return deHoy
  }
}

/**
 * El texto de «esto no está en tu plan», con el plan que dice la vigente y nunca uno escrito a mano. `capability` va seguido de dos
 * puntos y la frase habla de «esta función», para que concuerde con cualquier sujeto («Las promociones», «La DIOT», «Registrar merma»).
 */
export async function textoDePlanRequerido(featureCode: string, capability: string): Promise<string> {
  const plan = await planQueLaTrae(featureCode)
  if (plan === null) return `${capability}: esta función ya no se incluye en los planes (${featureCode}).`
  if (plan?.gratis) return `${capability}: esta función no está disponible en este local (requiere ${featureCode}).`
  const incluido = plan ? `, que trae el plan ${plan.nombre}` : ''
  return `${capability}: el plan actual de este local no incluye esta función (requiere ${featureCode}${incluido}). El dueño puede subir de plan en el dashboard (Configuración → Plan).`
}

/**
 * Tier/plan gate for MCP tools — mirrors the dashboard's FeatureGate using the
 * SAME authoritative resolver (venueHasFeatureAccess: grandfathered → allowed;
 * explicit VenueFeature grant → allowed; PLAN_PREMIUM → all; PLAN_PRO → all
 * except premium-only differentiators; FREE → explicit grants only).
 *
 * Returns null when the venue is entitled, or a friendly upsell message the
 * tool should surface as { ok:false, planRequired:true, error } — consistent
 * with cfdi_status. The plan named comes from the vigente offer (never written by hand). Feature CODES per capability follow the pricing catalog
 * (avoqado-web-dashboard/src/config/plan-catalog.ts):
 *   PRO     → ADVANCED_REPORTS · LOYALTY_PROGRAM · PROMOTIONS · RESERVATIONS · REFERRAL_PROGRAM
 *   PREMIUM → CFDI · INVENTORY_TRACKING · SERIALIZED_INVENTORY · COMMISSIONS
 */
export async function planGateMessage(venueId: string, featureCode: string, capability: string): Promise<string | null> {
  const entitled = await venueHasFeatureAccess(venueId, featureCode)
  if (entitled) return null
  return textoDePlanRequerido(featureCode, capability)
}
