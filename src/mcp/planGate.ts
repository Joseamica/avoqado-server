import { venueHasFeatureAccess } from '@/services/access/basePlan.service'
import logger from '@/config/logger'
import { FEATURE_CATALOG } from '@/config/featureCatalog'
import { CODIGOS_EDITABLES, planMinimoDe, type PlanTier } from '@/services/access/repartoDePlanes'
import { repartoDeLaVigente } from '@/services/access/repartosDeLaOferta'
import { vigenteV2ParaMostrar } from '@/services/billing/nombresDeLosPlanes'
import { aV2 } from '@/services/billing/planOfferV2'
import { PLANES_LIBRES_LISTOS } from '@/services/billing/planesLibresListos'
import { primerPlanQueLeSirve } from '@/services/planesLibres/planQueLeSirve'

/** Con la v1 (o sin versión del editor), los nombres fijos de siempre, aunque la v1 editada renombre un plan (Codex código r1 #8). */
const NOMBRE_DEL_PLAN: Record<PlanTier, string> = { FREE: 'Gratis', PRO: 'Pro', PREMIUM: 'Premium' }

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
 * incluyen el código (un OCULTO o RETIRADO nunca se nombra); con la v1 (o sin versión del editor), el reparto Gratis/Pro/Premium de hoy,
 * con sus nombres fijos.
 */
export async function planQueLaTrae(code: string, venueId?: string): Promise<PlanQueLaTrae | 'ESCRIBENOS' | null | undefined> {
  if (!CODIGOS_EDITABLES.includes(code)) return undefined
  try {
    const v2 = await vigenteV2ParaMostrar()
    if (v2) {
      const plan = aV2(v2.definition)
        .planes.filter(p => p.estado === 'EN_VENTA' && p.features.includes(code))
        .sort((a, b) => a.rango - b.rango)[0]
      if (!plan) return null
      // Ola r3 #10: con el negocio, el plan que se la da tal como la compra se lo vendería a ÉL (nunca Gratis, ni su mismo plan si su
      // versión no la trae); si ninguno, «Escríbenos». Sin negocio, apagado o si la trae el gratis, lo de hoy.
      if (venueId && PLANES_LIBRES_LISTOS && plan.rango > 0) {
        const suyo = await primerPlanQueLeSirve(v2, venueId, p => p.features.includes(code))
        return suyo ? { id: suyo.id, nombre: suyo.displayName, gratis: false } : 'ESCRIBENOS'
      }
      return { id: plan.id, nombre: plan.displayName, gratis: plan.rango === 0 }
    }
    const tier = planMinimoDe(await repartoDeLaVigente(), code)
    if (tier === null) return null
    return { id: tier, nombre: NOMBRE_DEL_PLAN[tier], gratis: tier === 'FREE' }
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
 * `null` sólo con una v2 donde ningún plan EN_VENTA la trae (Codex código r1 #10): quien llama dice que la función ya no se incluye
 * en los planes, nunca «sube a» un plan retirado (el mismo sentido que el `null` de `textoDePlanRequerido`).
 * Ola r5 (E, coherencia r3 #4): con `venueId`, el plan que la compra le vendería a ESE negocio (`planQueLaTrae` con el negocio); si
 * ninguno se la da, `'ESCRIBENOS'` (quien llama no recomienda subir a un plan que no se la da).
 */
export async function nombreDelPlanParaTexto(code: string, deHoy: string): Promise<string | null>
export async function nombreDelPlanParaTexto(code: string, deHoy: string, venueId: string): Promise<string | null | 'ESCRIBENOS'>
export async function nombreDelPlanParaTexto(code: string, deHoy: string, venueId?: string): Promise<string | null | 'ESCRIBENOS'> {
  try {
    if (!(await vigenteV2ParaMostrar())) return deHoy
    const plan = await planQueLaTrae(code, venueId)
    if (plan === null) return null
    if (plan === 'ESCRIBENOS' && venueId) return plan
    // Si la trae el plan gratis, «requiere el plan Gratis» no tiene sentido: queda el texto de hoy. (Sin negocio nunca es «Escríbenos».)
    if (plan === 'ESCRIBENOS' || plan?.gratis) return deHoy
    return plan?.nombre ?? deHoy
  } catch {
    return deHoy
  }
}

/** Las frases de un candado de función: con el plan que nombrar, la que lo ofrece; si no, la que toca. */
export interface FrasesDelCandado {
  conPlan: (plan: string) => string
  /** Con planes libres, ningún plan en venta la trae. */
  retirada: string
  /** Con planes libres, ninguno que ESE negocio pueda contratar se la da. */
  escribenos: string
  /** Con planes libres y sin un negocio (una organización): no se nombra un plan (ola r6, H). */
  sinNombre?: string
}

/**
 * Ola r6 (seguimiento): los candados que decían «plan Pro» escrito a mano (tarjetas de regalo, pases, ligas por prenda, pantalla de
 * cocina, reportes avanzados, pago al personal). Con planes libres (el interruptor y una v2 vigente), el plan que la compra le
 * vendería a ESE negocio (`nombreDelPlanParaTexto`); sin negocio, sin nombre. Apagado o con la v1, `deHoy`: develop byte por byte
 * (B4 P5: el candado que hoy dice «PRO», «PREMIUM» o «Premium» lo pasa).
 */
export async function fraseDelCandado(
  code: string,
  venueId: string | undefined,
  f: FrasesDelCandado,
  deHoy: string = 'Pro',
): Promise<string> {
  if (!PLANES_LIBRES_LISTOS) return f.conPlan(deHoy)
  if (!venueId) {
    const conV2 = await vigenteV2ParaMostrar().catch(() => null)
    return conV2 && f.sinNombre ? f.sinNombre : f.conPlan(deHoy)
  }
  const plan = await nombreDelPlanParaTexto(code, deHoy, venueId)
  return plan === null ? f.retirada : plan === 'ESCRIBENOS' ? f.escribenos : f.conPlan(plan)
}

/**
 * El texto de «esto no está en tu plan», con el plan que dice la vigente y nunca uno escrito a mano. `capability` va seguido de dos
 * puntos y la frase habla de «esta función», para que concuerde con cualquier sujeto («Las promociones», «La DIOT», «Registrar merma»).
 * Ola r6 (H): una consulta de varias sucursales pasa las que leyó. Con una sola, es su negocio; con varias, con planes libres (el
 * interruptor y una v2) no nombra un plan: el que la compra le vendería depende de cada sucursal. Apagado o con la v1, lo de hoy.
 */
export async function textoDePlanRequerido(featureCode: string, capability: string, venueId?: string | readonly string[]): Promise<string> {
  const uno = typeof venueId === 'string' ? venueId : venueId?.length === 1 ? venueId[0] : undefined
  const deLaVigente = await planQueLaTrae(featureCode, uno)
  const sinNombre =
    typeof deLaVigente === 'object' &&
    !!deLaVigente &&
    !deLaVigente.gratis &&
    typeof venueId === 'object' &&
    venueId.length > 1 &&
    PLANES_LIBRES_LISTOS &&
    (await vigenteV2ParaMostrar()) !== null
  const plan = sinNombre ? undefined : deLaVigente
  if (plan === null) return `${capability}: esta función ya no se incluye en los planes (${featureCode}).`
  if (plan === 'ESCRIBENOS')
    return `${capability}: el plan actual de este local no incluye esta función (requiere ${featureCode}). Escríbenos para agregarla.`
  if (plan?.gratis) return `${capability}: esta función no está disponible en este local (requiere ${featureCode}).`
  const incluido = plan ? `, que trae el plan ${plan.nombre}` : ''
  return `${capability}: el plan actual de este local no incluye esta función (requiere ${featureCode}${incluido}). El dueño puede subir de plan en el dashboard (Configuración → Plan).`
}

const PEDIRLO = 'desde el dashboard (Configuración → Plan).'

/**
 * El `message` del 403 de `checkFeatureAccess` y de los que copian su forma. Las apps y el panel lo enseñan tal cual, así que va en
 * español y sin la clave interna (ésa viaja en `featureCode`, que es lo que comparan). `caso`: su prueba suelta venció o se suspendió.
 */
export async function mensajeSinFuncion(
  featureCode: string,
  venueId: string | undefined,
  caso?: 'PRUEBA_VENCIDA' | 'SUSPENDIDA',
): Promise<string> {
  const nombre = FEATURE_CATALOG.find(f => f.featureCode === featureCode)?.names.es
  const [La, la] = nombre ? [`La función «${nombre}»`, `la función «${nombre}»`] : ['Esta función', 'esta función']
  const activar = `Pídele al dueño del negocio que la active ${PEDIRLO}`
  if (caso === 'PRUEBA_VENCIDA') return `La prueba de ${la} ya terminó. ${activar}`
  if (caso === 'SUSPENDIDA')
    return `${La} está suspendida por un pago fallido. Pídele al dueño del negocio que actualice el método de pago ${PEDIRLO}`
  const plan = await planQueLaTrae(featureCode, venueId)
  if (plan === null) return `${La} ya no se incluye en los planes.`
  if (plan === 'ESCRIBENOS') return `${La} no viene en tu plan. Escríbenos para agregarla.`
  return plan && !plan.gratis ? `${La} viene en el plan ${plan.nombre}. ${activar}` : `${La} no viene en tu plan. ${activar}`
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
  return textoDePlanRequerido(featureCode, capability, venueId)
}
