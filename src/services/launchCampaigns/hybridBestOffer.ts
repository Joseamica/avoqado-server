import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import logger from '@/config/logger'
import { FEATURE_CATALOG } from '@/config/featureCatalog'
import { utcTs } from '@/utils/sqlDates'
import { ofertaVigente } from '@/services/billing/planOffer'
import { hybridOfferDefinition, type HybridOfferDefinition } from './hybridOffer.schema'
import { productKeySql, type ProductKey } from './hybridProduct'
import type { FeatureGridOffer } from './hybridFeatureGrid.service'

export interface BestOffers {
  /** Cheapest offer this organization can buy now per product, PROMOTION or LIST. */
  best: Map<ProductKey, FeatureGridOffer>
  /** The product's LIST offer, only while ACTIVE and purchasable. */
  list: Map<ProductKey, FeatureGridOffer>
}

/** Every product the grid can show: the bound of both queries (one row per product at most). */
export const PRODUCT_KEYS: ProductKey[] = [
  ...FEATURE_CATALOG.flatMap(entry => (entry.featureCode ? [`FEATURE:${entry.featureCode}` as const] : [])),
  'PLAN:PRO',
  'PLAN:PREMIUM',
]

/**
 * FROM + WHERE of the offers this organization can buy now: the SQL twin of `hybridOfferBlocker` plus the rest of the purchase
 * path (`observeHybridQuote`): a promotion is used once per organization, and a generated promotion sells only while the LIST of
 * its product is ACTIVE. The integration test `hybrid-best-offer` checks it row by row against the TypeScript rules.
 * Columns hold UTC: every instant is bound with `utcTs`, never NOW() (the local session zone is America/Mexico_City).
 */
export function eligibleOffersSql(organization: { id: string; createdAt: Date }, now: Date): Prisma.Sql {
  const key = productKeySql('p')
  return Prisma.sql`
    FROM "HybridCampaign" c
    JOIN "HybridOfferPublication" p ON p.id = c."currentPublicationId"
    WHERE c.status = 'ACTIVE' AND c.listed AND c."startsAt" <= ${utcTs(now)}
      AND ${key} = ANY(${PRODUCT_KEYS}::text[])
      AND (c.purpose = 'LIST' OR (c."endsAt" > ${utcTs(now)} AND c."reservedCount" + c."redeemedCount" < c.capacity))
      AND CASE c.audience
        WHEN 'ORGANIZATIONS' THEN ${organization.id} = ANY(c."eligibleOrganizationIds")
        WHEN 'NEW_ORGANIZATIONS' THEN c."startsAt" <= ${utcTs(organization.createdAt)}
        ELSE TRUE END
      AND p."stripePriceId" <> '' AND p."stripeProductId" <> ''
      AND (p.definition->'terms'->'renewal'->>'kind' IS DISTINCT FROM 'REPRICE' OR p."stripeRenewalPriceId" <> '')
      AND (c.purpose = 'LIST' OR NOT EXISTS (
        SELECT 1 FROM "HybridRedemption" r
        WHERE r."campaignId" = c.id AND r."organizationId" = ${organization.id} AND r.status <> 'RELEASED'))
      AND (c."promotionGroupId" IS NULL OR EXISTS (
        SELECT 1 FROM "HybridCampaign" l WHERE l.purpose = 'LIST' AND l.status = 'ACTIVE' AND l."listProductKey" = ${key}))`
}

interface OfferRow {
  campaignId: string
  publicationId: string
  name: string
  definition: unknown
  includedFeatureCodes: string[]
  productKey: ProductKey
}

function offerView(row: OfferRow, definition: HybridOfferDefinition, listPrice: number | null): FeatureGridOffer {
  return {
    publicationId: row.publicationId,
    campaignId: row.campaignId,
    name: row.name,
    kind: definition.kind === 'PLAN' ? 'PLAN' : 'FEATURES',
    // Planes libres (A6): la lista de Pro o Premium que una v2 publica por su id sigue diciendo su tier (lo que pinta hoy el DASHBOARD);
    // un plan nuevo no tiene tier.
    planTier:
      definition.kind === 'PLAN'
        ? (definition.planTier ?? (definition.planId === 'PRO' || definition.planId === 'PREMIUM' ? definition.planId : null))
        : null,
    price: definition.terms.price,
    listPrice,
    renewal: definition.terms.renewal.kind,
    renewalPrice: definition.terms.renewal.kind === 'REPRICE' ? definition.terms.renewal.price : null,
    promotionCycles: definition.terms.promotionCycles,
    includedFeatureCodes: row.includedFeatureCodes,
  }
}

function views(rows: OfferRow[], listPriceOf: (key: ProductKey, price: number) => number | null) {
  const byProduct = new Map<ProductKey, FeatureGridOffer>()
  for (const row of rows) {
    const parsed = hybridOfferDefinition.safeParse(row.definition)
    if (!parsed.success) {
      logger.warn('best-offer: stored offer definition is invalid; offer skipped', {
        campaignId: row.campaignId,
        publicationId: row.publicationId,
      })
      continue
    }
    byProduct.set(row.productKey, offerView(row, parsed.data, listPriceOf(row.productKey, parsed.data.terms.price)))
  }
  return byProduct
}

/**
 * Spec §4.4 «selección exacta»: per product, the cheapest offer this organization can buy now, over ALL eligible campaigns.
 * Ties: price, then the LIST, then the newest campaign, then id (deterministic). Each query returns at most one row per
 * product (PRODUCT_KEYS bounds it; one LIST per product is a unique index). `listPrice` is the ACTIVE list's price.
 */
export async function bestOffersByProduct(organization: { id: string; createdAt: Date }, now: Date): Promise<BestOffers> {
  const eligible = eligibleOffersSql(organization, now)
  const columns = Prisma.sql`c.id AS "campaignId", p.id AS "publicationId", p.name, p.definition, p."includedFeatureCodes",
    ${productKeySql('p')} AS "productKey"`
  const noSeVenden = await planesQueNoSeVenden()
  // Codex código r2 #1: con una v2, ninguna oferta de un plan por su id (la compra híbrida no los vende en el bloque A: los vende E2).
  // Se quita en la consulta, antes de DISTINCT ON, para que no esconda la promoción clásica del mismo producto. Con la v1, la de hoy.
  const sinPlanesPorId = noSeVenden ? Prisma.sql`AND p.definition->>'planId' IS NULL` : Prisma.empty
  const [bestRows, listRows] = await Promise.all([
    prisma.$queryRaw<OfferRow[]>`
      SELECT DISTINCT ON ("productKey") ${columns} ${eligible} ${sinPlanesPorId}
      ORDER BY "productKey", (p.definition->'terms'->>'price')::numeric, (c.purpose = 'LIST') DESC, c."createdAt" DESC, c.id DESC`,
    prisma.$queryRaw<OfferRow[]>`SELECT ${columns} ${eligible} AND c.purpose = 'LIST'`,
  ])
  // A7: se quita TODA oferta (lista o promoción) de un plan que la v2 no vende. Si un plan no se vende, ninguna oferta suya cuenta, así
  // que quitar la elegida por DISTINCT ON no esconde otra mejor del mismo producto.
  const seVende = (row: OfferRow) => !row.productKey.startsWith('PLAN:') || !noSeVenden?.has(row.productKey.split(':')[1])
  const precios = views(listRows.filter(seVende), (_key, price) => price)
  // La lista de Pro que la v2 republicó por su id no se ofrece, pero su precio sigue siendo el de lista de la promoción clásica.
  const porId = (row: OfferRow) => typeof (row.definition as { planId?: unknown } | null)?.planId === 'string'
  const list = noSeVenden
    ? views(
        listRows.filter(row => seVende(row) && !porId(row)),
        (_key, price) => price,
      )
    : precios
  return { best: views(bestRows.filter(seVende), key => precios.get(key)?.price ?? null), list }
}

/**
 * A7: los planes de la v2 vigente que no están EN_VENTA (el mismo estado que lee la compra). Con la v1, `null`: no se filtra nada. Lo
 * leen el catálogo y «Ver ofertas» (Codex código r2 #2), que sólo MUESTRAN (la cotización es la guarda), así que si la oferta no se
 * puede leer no se filtra (`null`) y queda un warn. Mostrar un oculto a quien trae su liga, o un retirado a quien tiene su prueba, es
 * de E2.
 */
export async function planesQueNoSeVenden(): Promise<Set<string> | null> {
  try {
    const { definition } = await ofertaVigente()
    if (definition.schemaVersion !== 2) return null
    return new Set(definition.planes.filter(p => p.estado !== 'EN_VENTA').map(p => p.id))
  } catch (error) {
    logger.warn('best-offer: no se pudo leer la oferta vigente; no se filtran los planes fuera de venta', {
      error: error instanceof Error ? error.message : String(error),
    })
    return null
  }
}
