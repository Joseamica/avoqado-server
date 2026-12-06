import { venueHasFeatureAccess } from '@/services/access/basePlan.service'
import { CODIGOS_EDITABLES, planMinimoDe, type PlanTier } from '@/services/access/repartoDePlanes'
import { repartoDeLaVigente } from '@/services/access/repartosDeLaOferta'
import { nombresDeLosPlanes } from '@/services/billing/nombresDeLosPlanes'

/**
 * El plan más bajo que trae `code` en la oferta VIGENTE (planes editables F2): `undefined` si no se sabe (un código que el editor no
 * mueve, o la vigente no se pudo leer: nunca tumba la llamada de un cliente) y `null` si ningún plan lo trae.
 */
export async function planQueLaTrae(code: string): Promise<PlanTier | null | undefined> {
  if (!CODIGOS_EDITABLES.includes(code)) return undefined
  try {
    return planMinimoDe(await repartoDeLaVigente(), code)
  } catch {
    return undefined
  }
}

/**
 * El texto de «esto no está en tu plan», con el plan que dice la vigente y nunca uno escrito a mano. `capability` va seguido de dos
 * puntos y la frase habla de «esta función», para que concuerde con cualquier sujeto («Las promociones», «La DIOT», «Registrar merma»).
 */
export async function textoDePlanRequerido(featureCode: string, capability: string): Promise<string> {
  const plan = await planQueLaTrae(featureCode)
  if (plan === null) return `${capability}: esta función ya no se incluye en los planes (${featureCode}).`
  if (plan === 'FREE') return `${capability}: esta función no está disponible en este local (requiere ${featureCode}).`
  // A7: el nombre como lo dice la vigente (nunca lanza; sin versión del editor, los de hoy).
  const incluido = plan ? `, que trae el plan ${(await nombresDeLosPlanes())[plan]}` : ''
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
