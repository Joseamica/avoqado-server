/**
 * Planes editables (B4): UNA sola lectura pública de los planes pagados, para todo lector (correos, DASHBOARD, presentación, MCP).
 *
 * Sale de `ofertaVigente()` y copia SÓLO los campos públicos: nada de `stripePriceId` ni del nombre del producto de Stripe.
 * Dinero en centavos (netos y con IVA); quien lo muestra convierte a pesos. `offerVersion` es el número de la vigente
 * únicamente si la publicó el editor (2 o más); con la v1, el respaldo o sin versiones es `null` (paridad con lo de hoy).
 * Si la vigente está dañada lanza lo que lanza `ofertaVigente` (503 `PLAN_NOT_CONFIGURED`): nunca el respaldo. Una versión del
 * editor (≥ 2) con un plan EN VENTA al que le falta el `stripePriceId` de una periodicidad también es oferta dañada (mismo 503): se
 * anunciaría un precio que el cobro no puede usar. Un plan fuera de venta sin ids es una versión válida. La v1 y el respaldo
 * guardan los ids en `null` y siguen como hoy.
 */
import type { Prisma, PrismaClient } from '@prisma/client'
import { FEATURE_CATALOG, type FeatureCatalogEntry } from '@/config/featureCatalog'
import { DESTACADAS_POR_GIRO, type GiroDestacado } from '@/config/destacadasPorGiro'
import { CODIGOS_EDITABLES } from '@/services/access/repartoDePlanes'
import { ofertaRota, ofertaVigente, repartoDeDefinicion, type PrecioDeLaVersion } from './planOffer'
import { planDeLaOferta, planDePagoDe, type PlanDePagoDeLaVersion } from './planOfferV2'

type Db = Prisma.TransactionClient | PrismaClient

export interface PrecioPublico {
  netCents: number
  grossCents: number
}

export interface PlanPagadoPublico {
  displayName: string
  onSale: boolean
  requiresCard: boolean
  trialDays: number
  /** Funciones que trae el plan en la vigente (códigos editables). */
  features?: string[]
  monthly: PrecioPublico
  annual: PrecioPublico
}

export interface PlanesPublicos {
  /** Número de la vigente SÓLO si la publicó el editor (≥ 2); `null` con la v1, el respaldo o sin versiones. */
  offerVersion: number | null
  FREE: { displayName: string; features?: string[] }
  PRO: PlanPagadoPublico
  PREMIUM: PlanPagadoPublico
  /** Nombre en es/en/fr de cada función editable. */
  featureNames?: Record<string, FeatureCatalogEntry['names']>
  /** Funciones destacadas por giro, en el orden de las viñetas de la página de precios. */
  destacadasPorGiro?: Record<GiroDestacado, string[]>
}

const NOMBRES_EDITABLES: Record<string, FeatureCatalogEntry['names']> = Object.fromEntries(
  FEATURE_CATALOG.flatMap(e => (e.featureCode && CODIGOS_EDITABLES.includes(e.featureCode) ? [[e.featureCode, { ...e.names }]] : [])),
)

const precio = (p: PrecioDeLaVersion): PrecioPublico => ({ netCents: p.netCents, grossCents: p.grossCents })

export function planPagadoPublico(plan: PlanDePagoDeLaVersion): PlanPagadoPublico {
  return {
    displayName: plan.displayName,
    onSale: plan.estado === 'EN_VENTA',
    requiresCard: plan.requiresCard,
    trialDays: plan.trialDays,
    monthly: precio(plan.monthly),
    annual: precio(plan.annual),
  }
}

export async function planesPublicos(db?: Db): Promise<PlanesPublicos> {
  const vigente = await ofertaVigente(db)
  const { definition } = vigente
  if (!vigente.respaldo && vigente.number >= 2) {
    for (const tier of ['PRO', 'PREMIUM'] as const) {
      const plan = planDePagoDe(definition, tier)
      if (plan.estado === 'EN_VENTA' && (!plan.monthly.stripePriceId || !plan.annual.stripePriceId))
        throw ofertaRota(vigente.versionId as string, `la vigente en venta no trae el precio de Stripe de ${tier}`)
    }
  }
  // Las listas salen de la MISMA definición que los precios: nunca de dos versiones distintas.
  const reparto = repartoDeDefinicion(definition)
  return {
    offerVersion: !vigente.respaldo && vigente.number >= 2 ? vigente.number : null,
    FREE: { displayName: planDeLaOferta(definition, 'FREE').displayName, features: [...reparto.FREE] },
    PRO: { ...planPagadoPublico(planDePagoDe(definition, 'PRO')), features: [...reparto.PRO] },
    PREMIUM: { ...planPagadoPublico(planDePagoDe(definition, 'PREMIUM')), features: [...reparto.PREMIUM] },
    featureNames: NOMBRES_EDITABLES,
    destacadasPorGiro: Object.fromEntries(Object.entries(DESTACADAS_POR_GIRO).map(([g, c]) => [g, [...c]])) as Record<
      GiroDestacado,
      string[]
    >,
  }
}
