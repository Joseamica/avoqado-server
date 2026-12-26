import { FEATURE_CATALOG, RETIRADAS_DE_LA_VENTA } from '@/config/featureCatalog'

// Módulo PURO (sólo importa el catálogo, sin efectos): el reparto de planes y la regla «¿este plan concede esta función?».
// `basePlan.service.ts` re-exporta cada nombre de aquí para que nadie cambie su import.

/**
 * Paid base-plan tier codes (Feature.code), highest tier last in conceptual order.
 * Both grant a paid-plan blanket unlock, but they differ in WHICH features they
 * unlock — see {@link PREMIUM_ONLY_CODES} and {@link getVenueBaseTier}:
 *   - PLAN_PREMIUM (top tier) unlocks ALL non-tier features.
 *   - PLAN_PRO unlocks all non-tier features EXCEPT the Premium-only differentiators.
 */
export const PAID_PLAN_TIER_CODES = ['PLAN_PRO', 'PLAN_PREMIUM'] as const

/**
 * Premium-only differentiators (Feature.code): features that require an active
 * PLAN_PREMIUM base plan. The PLAN_PRO tier does NOT blanket-grant these — a Pro
 * venue only gets them via its OWN explicit, active VenueFeature row (grandfather),
 * never from the tier grant.
 *
 * MUST mirror the PREMIUM tier's `includes` in the dashboard catalog
 * (avoqado-web-dashboard/src/config/plan-catalog.ts) by exact name — a mismatch
 * means the server blanket-grants to Pro something the catalog sells as Premium.
 * Codes without a Feature row are still valid here: the gate works off the code
 * string (the explicit-grant lookup simply finds nothing).
 *
 * PROMOTIONS (combos, bundles, 2x1) es PRO a propósito y por eso NO aparece
 * aquí: vive en LEGACY_PLAN_CODES, y un código que no está en esa lista no lo
 * trae ningún plan. Ver promotionsFeature.test.ts, que ancla la decisión —
 * meterlo en esta lista dejaría fuera a los PRO, que son los que más pelean por
 * ticket promedio.
 */
export const PREMIUM_ONLY_CODES = [
  'CFDI',
  'INVENTORY_TRACKING',
  // 'ADVANCED_ANALYTICS' removed 2026-07-01: dead pay-per-feature code (deactivated as sellable
  // in Jan 2025, never gated any route/tool). Do NOT re-add from old docs — the Premium "analítica
  // predictiva" sales bullet is featureKeys copy, not a real code. See plan-catalog.ts PREMIUM.
  'COMMISSIONS',
  'ATTENDANCE_TRACKING',
  'SERIALIZED_INVENTORY',
  'AUTO_REORDER',
  'TRANSACTION_EXPORT',
  'MERCHANT_ROUTING_RULES', // Reglas condicionales de visibilidad/auto-selección de merchants en TPV (2026-07-10)
  'DELIVERY_CHANNELS', // Delivery apps vía agregador (2026-07-18)
  // Hub LAN offline (Fase 3, 2026-07-24): sin internet los POS se coordinan
  // ENTRE SÍ por la red local (árbitro electo + leases de mesa con TTL y época)
  // para PREVENIR el doble-abre en vez de detectarlo al reconectar. Solo tiene
  // sentido con varios dispositivos — el perfil que ya paga Premium.
  'OFFLINE_LAN_HUB',
  // Báscula por USB-serial (vales por área, 2026-07-28): driver de trama real
  // (estable/inestable, neto/bruto, sobrecarga), no el parser de captura manual.
  // Premium porque va con kit certificado e INSTALACIÓN: una sola combinación
  // probada (Rhino BAR-8RS + adaptador concreto + Sunmi D3) antes de prometer
  // chipsets genéricos. El riesgo principal es el baud/trama, no el software.
  //
  // 🔴 AQUÍ VA SÓLO ESTE CÓDIGO DE LOS TRES DEL SPEC. `AREA_TICKETS` y
  // `VARIABLE_WEIGHT_BARCODE` son **PRO**, y PRO es BLANKET: esta lista sólo
  // enumera los diferenciadores PREMIUM, así que meter un código PRO aquí lo
  // volvería Premium y le quitaría a los venues Pro algo que ya les vendimos.
  // El test `tests/unit/services/access/areaTicketsTierMirror.test.ts` falla si
  // alguien los agrega.
  'SCALE_INTEGRATION',
  // Generación de sugerencias de upsell por IA (2026-08-04). PREMIUM porque son
  // tokens que paga Avoqado, no el cliente.
  //
  // 🔴 AQUÍ VA SÓLO `UPSELL_AI`. El motor de upsell (`UPSELL`) es **PRO**, y PRO
  // es BLANKET: esta lista enumera únicamente los diferenciadores PREMIUM, así que
  // meter `UPSELL` aquí lo volvería Premium y le quitaría a los venues Pro algo que
  // ya les vendimos. Sin PREMIUM el motor funciona completo — sólo no autogenera
  // propuestas ni textos.
  'UPSELL_AI',
] as const

/**
 * Diferenciadores Premium por REGLA que todavía NO viven en el catálogo de presentación (`FEATURE_CATALOG`): no se
 * listan, no se venden y no entran en ninguna oferta comercial. Existe porque `featureCatalog.test.ts` exige que cada
 * código de `PREMIUM_ONLY_CODES` tenga su entrada Premium en el catálogo, y agregar una entrada cambia la huella
 * (`definitionHash`) de TODAS las publicaciones vigentes.
 *
 * SHOPIFY_INTEGRATION — conector Shopify, Fase 1 piloto (spec 2026-10-07 §12 bis.15). En la Fase 5 (App 2 pública) se
 * mueve a PREMIUM_ONLY_CODES junto con su entrada en FEATURE_CATALOG; `shopifyTierMirror.test.ts` falla si queda en los
 * dos. El dashboard NO la espeja en plan-catalog.ts ni en plan-comparison.ts (comprar Premium hoy no la ANUNCIA; el
 * acceso lo concede la regla y el piloto lo cierra SHOPIFY_PILOTO_SHOPS): su pantalla decide con `grantedFeatureCodes`
 * de /plan-tier y, sin acceso, enseña «Shopify está en piloto».
 */
export const PREMIUM_ONLY_SIN_CATALOGO = ['SHOPIFY_INTEGRATION'] as const

/**
 * Funciones de PILOTO: las concede SÓLO el superadmin, negocio por negocio (diálogo «Activar función»). $0, fuera de
 * `FEATURE_CATALOG` y de toda lista de plan. 🔴 No van en ninguna lista de arriba: cualquiera de ellas las concedería por plan.
 * Se excluyen de todo lo que concede «todas las funciones» (demo en vivo, semilla, alta), de la concesión ficticia por exención
 * del estado de funciones del panel y de la sincronización con Stripe. Las apps las leen de `grantedFeatureCodes`, que sólo trae
 * concesiones reales.
 *
 * MESAS_SIN_RED — D5 (11-nov-2026): la tablet que tomó una mesa la cobra en efectivo sin internet; piloto en 3–5 restaurantes
 * (docs/audit/2026-11-11-mesas-cobro-sin-red/rulings-r5.md, R5-2 y R5-3). Al terminar el piloto se quitan el código y su fila.
 */
export const CODIGOS_DE_PILOTO = ['MESAS_SIN_RED'] as const

/**
 * Free-tier codes (Feature.code): capabilities the FREE plan PROMISES (dashboard
 * catalog FREE `includes`), granted to EVERY venue regardless of plan — even with
 * no base plan at all. Without this, a brand-new Free venue gets 403 on routes the
 * pricing page says are included (e.g. the chatbot). Mirror plan-catalog.ts FREE.
 */
export const FREE_TIER_CODES = ['CHATBOT'] as const // AVAILABLE_BALANCE moved to PRO (founder: available balance = PRO)

export type BaseTier = 'PREMIUM' | 'PRO'

// The legacy plan contract as of 2026-09-27. Adding presentation catalog entries must not
// silently expand it. New commercial plan publications freeze their own inclusion snapshot.
export const LEGACY_PLAN_CODES = new Set<string>([
  'CHATBOT',
  'ADVANCED_REPORTS',
  'LOYALTY_PROGRAM',
  'RESERVATIONS',
  'TABLE_SERVICE',
  'ONLINE_ORDERING',
  'UPSELL',
  'REFERRAL_PROGRAM',
  'PROMOTIONS',
  'CUSTOMER_CAMPAIGNS',
  'GOOGLE_REVIEW_REDIRECT',
  'CASH_RECONCILIATION',
  'BANK_RECONCILIATION',
  'AVAILABLE_BALANCE',
  'BANKING_HUB',
  'VENUE_AUDIT_LOG',
  'AI_ASSISTANT_BUBBLE',
  'AREA_TICKETS',
  'VARIABLE_WEIGHT_BARCODE',
  'PRICE_LABELS', // Already PRO on Android/iOS since 2026-09-23; preserve it in exact snapshots.
  'WHITE_LABEL_DASHBOARD',
  'MASTER_CATALOG',
  'KITCHEN_DISPLAY', // Pro (founder D-A, 27-sep): kitchen display by station, offline included.
  'AGGREGATOR_PASSES', // Pro (founder D4, 2-oct): pases de TotalPass y Wellhub; suelta $199/mes.
  'SERVICE_PAY', // Pro (founder D3, 5-oct): pago al personal (clases, comisiones y propinas); suelta $199/mes por sucursal.
  'CUSTOMER_DISPLAY_PROMOS', // Pro (founder, spec §5.8, 21-sep): promos en reposo de la pantalla del cliente; sin venta suelta ni fila Feature hasta F3.
  'GIFT_CARDS', // Pro (founder D1, 14-oct): tarjetas de regalo; suelta $249/mes con IVA. El candado sólo cubre VENDER y PRENDER.
  'PRODUCT_VARIANTS', // Pro (founder, 12-oct): variantes de producto (talla, color, presentación). Square y Clip las dan gratis; aquí se cobran en el plan.
  'DEVICE_MENUS', // Pro (founder 30-oct): menú de cada aparato, sin precio suelto
  ...PREMIUM_ONLY_CODES,
  ...PREMIUM_ONLY_SIN_CATALOGO,
])

/**
 * ¿El plan `tier` concede por sí solo el código `code`? Predicado PURO, sin base de datos.
 *
 * Los portones de una sucursal (acceso, payload de funciones, estado del panel, «ya lo incluye tu plan» y la cuadrícula
 * híbrida) ya NO llaman aquí: su única entrada es {@link elPlanIncluye}. Esta regla queda como la fija para los códigos NO
 * editables y como la foto congelada de la v1 (`REPARTO_V1` debe coincidir con ella); el sistema híbrido también la usa.
 */
export function elPlanConcede(tier: BaseTier, code: string): boolean {
  if ((PAID_PLAN_TIER_CODES as readonly string[]).includes(code)) return false // un plan no concede otro plan
  if ((FREE_TIER_CODES as readonly string[]).includes(code)) return true // ya es gratis para todos
  // Explicit current catalog; a new unknown code cannot inherit a paid tier by omission.
  if (!LEGACY_PLAN_CODES.has(code)) return false
  if (tier === 'PREMIUM') return true
  return !(PREMIUM_ONLY_CODES as readonly string[]).includes(code) && !(PREMIUM_ONLY_SIN_CATALOGO as readonly string[]).includes(code)
}

export type PlanTier = 'FREE' | 'PRO' | 'PREMIUM'
export type RepartoDePlanes = Readonly<Record<PlanTier, readonly string[]>>

/**
 * Códigos que un reparto puede mover: los CONFIGURABLES del catálogo, sin los planes, los pilotos, lo que aún no vive en el
 * catálogo y lo retirado de la venta. Ordenado.
 */
export const CODIGOS_EDITABLES: readonly string[] = (() => {
  const fuera = new Set<string>([...PAID_PLAN_TIER_CODES, ...CODIGOS_DE_PILOTO, ...PREMIUM_ONLY_SIN_CATALOGO, ...RETIRADAS_DE_LA_VENTA])
  const codigos = FEATURE_CATALOG.flatMap(e =>
    e.offering === 'CONFIGURABLE' && e.featureCode && !fuera.has(e.featureCode) ? [e.featureCode] : [],
  )
  return Object.freeze([...new Set(codigos)].sort())
})()

/**
 * Foto del reparto de hoy (30-nov-2026), escrita a mano: NO se calcula al arrancar. Una prueba exige que coincida con
 * `CODIGOS_EDITABLES.filter(c => elPlanConcede(tier, c))`; si alguien agrega un código a `LEGACY_PLAN_CODES` la prueba falla
 * y obliga a decidir. La v1 nunca cambia sola.
 */
export const REPARTO_V1: RepartoDePlanes = Object.freeze({
  FREE: Object.freeze([]),
  PRO: Object.freeze([
    'ADVANCED_REPORTS',
    'AGGREGATOR_PASSES',
    'AI_ASSISTANT_BUBBLE',
    'AREA_TICKETS',
    'AVAILABLE_BALANCE',
    'BANK_RECONCILIATION',
    'CASH_RECONCILIATION',
    'CUSTOMER_CAMPAIGNS',
    'CUSTOMER_DISPLAY_PROMOS',
    'DEVICE_MENUS',
    'GIFT_CARDS',
    'GOOGLE_REVIEW_REDIRECT',
    'KITCHEN_DISPLAY',
    'LOYALTY_PROGRAM',
    'ONLINE_ORDERING',
    'PRICE_LABELS',
    'PRODUCT_VARIANTS',
    'PROMOTIONS',
    'REFERRAL_PROGRAM',
    'RESERVATIONS',
    'SERVICE_PAY',
    'TABLE_SERVICE',
    'UPSELL',
    'VARIABLE_WEIGHT_BARCODE',
    'VENUE_AUDIT_LOG',
  ]),
  PREMIUM: Object.freeze([
    'ADVANCED_REPORTS',
    'AGGREGATOR_PASSES',
    'AI_ASSISTANT_BUBBLE',
    'AREA_TICKETS',
    'ATTENDANCE_TRACKING',
    'AUTO_REORDER',
    'AVAILABLE_BALANCE',
    'BANK_RECONCILIATION',
    'CASH_RECONCILIATION',
    'CFDI',
    'COMMISSIONS',
    'CUSTOMER_CAMPAIGNS',
    'CUSTOMER_DISPLAY_PROMOS',
    'DELIVERY_CHANNELS',
    'DEVICE_MENUS',
    'GIFT_CARDS',
    'GOOGLE_REVIEW_REDIRECT',
    'INVENTORY_TRACKING',
    'KITCHEN_DISPLAY',
    'LOYALTY_PROGRAM',
    'MERCHANT_ROUTING_RULES',
    'OFFLINE_LAN_HUB',
    'ONLINE_ORDERING',
    'PRICE_LABELS',
    'PRODUCT_VARIANTS',
    'PROMOTIONS',
    'REFERRAL_PROGRAM',
    'RESERVATIONS',
    'SCALE_INTEGRATION',
    'SERIALIZED_INVENTORY',
    'SERVICE_PAY',
    'TABLE_SERVICE',
    'TRANSACTION_EXPORT',
    'UPSELL',
    'UPSELL_AI',
    'VARIABLE_WEIGHT_BARCODE',
    'VENUE_AUDIT_LOG',
  ]),
})

export interface VersionPublicada {
  numero: number
  publicadaEn: Date | null
  /** Las funciones de Gratis, Pro y Premium: las MISMAS listas que `porPlan` trae para esos tres ids. */
  reparto: RepartoDePlanes
  /** Las funciones de CADA plan de la versión, por id (en una v1, sólo Gratis, Pro y Premium; en una v2, también los nuevos y los retirados). */
  porPlan: Readonly<Record<string, readonly string[]>>
}
export interface Repartos {
  vigente: number
  versiones: readonly VersionPublicada[]
}
/** `reparto` y `porPlan` de una versión con sólo Gratis, Pro y Premium (una v1, o lo que arma el editor clásico): las mismas listas. */
export function funcionesClasicas(reparto: RepartoDePlanes): Pick<VersionPublicada, 'reparto' | 'porPlan'> {
  return { reparto, porPlan: reparto }
}

export const REPARTOS_V1: Repartos = Object.freeze({
  vigente: 1,
  versiones: Object.freeze([Object.freeze({ numero: 1, publicadaEn: null, ...funcionesClasicas(REPARTO_V1) })]),
})

export function repartoVigente(r: Repartos): RepartoDePlanes {
  const v = r.versiones.find(x => x.numero === r.vigente)
  if (!v) throw new Error(`Reparto vigente ${r.vigente} no está entre las versiones`)
  return v.reparto
}

/** La versión que regía en `fecha`: la de mayor número publicada en o antes de esa fecha; si ninguna, 1. */
export function versionEn(r: Repartos, fecha: Date): number {
  let n = 1
  for (const v of r.versiones) if (v.publicadaEn && v.publicadaEn <= fecha && v.numero > n) n = v.numero
  return n
}

/** El número más alto cuyo reparto trae `code` para `tier`; 0 si ninguno. */
export function ultimaQueLoTrae(r: Repartos, tier: PlanTier, code: string): number {
  let n = 0
  for (const v of r.versiones) if (v.numero > n && v.reparto[tier].includes(code)) n = v.numero
  return n
}

export interface PlanDelNegocio {
  /** Filas `PLAN_*` en ventana de acceso. */
  legacy: readonly BaseTier[]
  /** Contratos híbridos con concesión vigente. */
  campana: readonly BaseTier[]
  /** Filas legacy con suscripción de Stripe, con la versión desde la que pagan. */
  pagadas: readonly { tier: BaseTier; entrada: number }[]
}

/** ¿El plan del negocio incluye `code`? Con la v1 contesta igual que `elPlanConcede`. */
export function elPlanIncluye(plan: PlanDelNegocio, code: string, r: Repartos): boolean {
  if ((PAID_PLAN_TIER_CODES as readonly string[]).includes(code) || (CODIGOS_DE_PILOTO as readonly string[]).includes(code)) return false
  if (!CODIGOS_EDITABLES.includes(code)) {
    return (FREE_TIER_CODES as readonly string[]).includes(code) || plan.legacy.some(t => elPlanConcede(t, code))
  }
  const v = repartoVigente(r)
  return (
    v.FREE.includes(code) ||
    [...plan.legacy, ...plan.campana].some(t => v[t].includes(code)) ||
    plan.pagadas.some(p => ultimaQueLoTrae(r, p.tier, code) >= p.entrada)
  )
}

/**
 * ¿El plan `tier` trae `code` AL COMPRARLO hoy? Lo que se vende es la vigente (Task 12): un editable, si la vigente de `tier` lo
 * trae; lo demás, la regla fija ({@link elPlanConcede}). Quien vende lee `r` con `repartosPublicados({ sinCache: true, estricto:
 * true })`: con la vigente dañada, cotizar y aceptar son 503. Lo que el negocio YA tiene no sale de aquí: es {@link elPlanIncluye}.
 */
export function elPlanTraeAlComprar(tier: BaseTier, code: string, r: Repartos): boolean {
  if (!CODIGOS_EDITABLES.includes(code)) return elPlanConcede(tier, code)
  return repartoVigente(r)[tier].includes(code)
}

/**
 * ¿Lo tendrá quien paga `tier` entrando con la versión `entrada`? La regla de `pagadas` en {@link elPlanIncluye}: lo trae esa versión
 * o una posterior (quien paga conserva lo de su entrada y gana lo que se agregue). Es lo que mide el solape de una compra con versión
 * cotizada o aceptada (Codex b23 #3 y r2 #1): con sólo la versión de entrada, una función agregada después se cobraba aparte y además
 * la daba el plan.
 */
export function elPlanTraeConEntrada(tier: BaseTier, code: string, entrada: number, r: Repartos): boolean {
  if (!CODIGOS_EDITABLES.includes(code)) return elPlanConcede(tier, code)
  return ultimaQueLoTrae(r, tier, code) >= entrada
}

/**
 * Los códigos del CATÁLOGO que da `plan` por la regla ({@link elPlanIncluye}), ordenados: lo que un negocio «ya tiene» por su plan
 * (también la suscripción saliente de una compra, con SU entrada) y lo que cubre una dependencia. Lo que se cotiza (CONTACT) nunca
 * viene con un plan; lo de la ficha base (`minimumTier` FREE), siempre. Con la v1 y `legacy: [tier]`, lo mismo que `planIncludes`.
 */
export function codigosDelPlan(plan: PlanDelNegocio, r: Repartos): string[] {
  const codigos = FEATURE_CATALOG.flatMap(e =>
    e.featureCode && (e.minimumTier === 'FREE' || (e.offering === 'CONFIGURABLE' && elPlanIncluye(plan, e.featureCode, r)))
      ? [e.featureCode]
      : [],
  )
  return [...new Set(codigos)].sort()
}

/**
 * Lo que da un contrato híbrido (Task 12b, Codex r6 #1): un paquete o función, su composición; uno de PLAN, su composición congelada
 * y, por la regla 6, lo que su plan le da con la versión que regía al crearse (`versionEn(createdAt)`), igual que en los portones.
 * Es el «antes» de lo que el dueño pierde al cambiarlo o terminarlo.
 * Planes libres E2: un plan v2 (con `planId`, aunque lleve el tier para las apps viejas) da sólo lo congelado al comprarlo; el reparto
 * vigente de su tier no le suma nada.
 */
export function loQueDaElContrato(
  c: { planTier: string | null; planId?: string | null; featureCodes: readonly string[]; createdAt: Date },
  r: Repartos,
): string[] {
  if (c.planId || (c.planTier !== 'PRO' && c.planTier !== 'PREMIUM')) return [...c.featureCodes]
  const regla = codigosDelPlan(
    { legacy: [], campana: [c.planTier], pagadas: [{ tier: c.planTier, entrada: versionEn(r, c.createdAt) }] },
    r,
  )
  return [...new Set([...c.featureCodes, ...regla])].sort()
}

/** El plan más bajo cuyo reparto trae `code`, o null. */
export function planMinimoDe(reparto: RepartoDePlanes, code: string): PlanTier | null {
  for (const t of ['FREE', 'PRO', 'PREMIUM'] as const) if (reparto[t].includes(code)) return t
  return null
}

/** El plan mínimo de CADA editable en `reparto`; 'NONE' = ningún plan lo trae (la app no cae a su mapa fijo). */
export function planMinimoDeCadaEditable(reparto: RepartoDePlanes): Record<string, PlanTier | 'NONE'> {
  return Object.fromEntries(CODIGOS_EDITABLES.map(c => [c, planMinimoDe(reparto, c) ?? 'NONE']))
}
