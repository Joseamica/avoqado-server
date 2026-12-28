import prisma from '@/utils/prismaClient'
import logger from '@/config/logger'
import { ConflictError, NotFoundError } from '@/errors/AppError'
import { FEATURE_CATALOG, RETIRADAS_DE_LA_VENTA, type FeatureCatalogEntry } from '@/config/featureCatalog'
import { FREE_TIER_CODES, getVenueGrantedFeatureCodes, planDelNegocio } from '@/services/access/basePlan.service'
import { elPlanIncluye, repartoVigente, type PlanDelNegocio, type Repartos } from '@/services/access/repartoDePlanes'
import { resolveGrandfathered } from '@/services/access/grandfather'
import { vigenteV2ParaMostrar } from '@/services/billing/nombresDeLosPlanes'
import { PLANES_LIBRES_LISTOS } from '@/services/billing/planesLibresListos'
import { aV2, planDe } from '@/services/billing/planOfferV2'
import { catalogVersion, conPlanMinimo } from './featureCatalog.service'
import { bestOffersByProduct, offerView, type BestOffers } from './hybridBestOffer'
import { lasQueDaLaGracia, ORIGEN_DE_LA_CONCESION } from './hybridCoverage'
import { hybridOfferDefinition } from './hybridOffer.schema'
import type { ProductKey } from './hybridProduct'

export type FeatureAccessSource = 'GRANDFATHERED' | 'FREE' | 'PLAN' | 'CONTRACT' | 'STANDALONE' | 'NONE'

export interface FeatureAccess {
  source: FeatureAccessSource
  contractId: string | null
  paidThrough: string | null
  cancelAt: string | null
  /** hz:e5b93316:D6: su plan ya terminó y sólo la tiene por los 3 días de después: se apaga sola, y se puede comprar para conservarla. */
  soloPorLaGracia?: true
}

export interface FeatureGridOffer {
  publicationId: string
  campaignId: string
  name: string
  kind: 'PLAN' | 'FEATURES'
  planTier: 'PRO' | 'PREMIUM' | null
  /** First charge, in pesos, IVA included. */
  price: number
  /** The product's ACTIVE list price (struck through next to a promotion), or null without one. */
  listPrice: number | null
  renewal: 'SAME_PRICE' | 'REPRICE' | 'END'
  /** Price after the promotion when it renews at another price. */
  renewalPrice: number | null
  promotionCycles: number | null
  includedFeatureCodes: string[]
  /**
   * Planes libres (ola r5, coherencia r3 #6), sólo en `planesDeLaOferta`: si este negocio es titular del plan, la lista de la versión de
   * su contrato, que es lo que la compra de plan le cotiza (`cotizarPlan`), cuando no es la oferta de arriba (el precio público). Ola r6
   * (I): con las funciones de esa versión (lo que esa compra le da), no las de la oferta de arriba. P1: y su tope de usuarios (null = sin
   * tope). El intervalo es el de la llave (`<id>` al mes, `<id>:YEARLY` al año).
   */
  suVersion?: { ofertaNumero: number; publicationId: string; price: number; includedFeatureCodes: string[]; usuarios: number | null }
  /** P1: el plan ya no se vende (retirado u oculto) y sólo sale porque este negocio es su titular; los de arriba son los de su versión. */
  fueraDeVenta?: true
  /** Con `fueraDeVenta`: no está retirado sino oculto; se sigue vendiendo con su liga, que es como entró su titular. */
  oculto?: true
  /** B2-S2 (Codex d3 plan r2 H5): el tope de usuarios de un plan por su id (null = sin tope); los planes por tier no lo traen. */
  usuarios?: number | null
}

export interface FeatureGridEntry {
  id: string
  featureCode: string | null
  names: FeatureCatalogEntry['names']
  description: string
  category: FeatureCatalogEntry['category']
  minimumTier: FeatureCatalogEntry['minimumTier']
  offering: FeatureCatalogEntry['offering']
  access: FeatureAccess
  /** The cheapest single-function offer this organization can buy now, or null. */
  offer: FeatureGridOffer | null
  /** The function's LIST offer when it is not already `offer`: the alternative when a promotion can't be used (spec §5). */
  listOffer: FeatureGridOffer | null
}

export interface FeatureGrid {
  catalogVersion: string
  /** False while hybrid sales are closed: functions show, without prices or offers. */
  purchasesEnabled: boolean
  /** The purchasable PLAN offer per tier, for the plan row and "Pro ↔ Premium". */
  plans: { PRO: FeatureGridOffer | null; PREMIUM: FeatureGridOffer | null }
  /** Each tier's LIST offer, to rebuild a plan line at its list price (spec §5). */
  planListOffers: { PRO: FeatureGridOffer | null; PREMIUM: FeatureGridOffer | null }
  /**
   * Planes libres (coherencia B1 r1 #7), sólo con el interruptor prendido y una v2: la mejor oferta de cada plan que se vende por su id
   * (`BASICO_2`, `PRO:YEARLY`…), lo mismo que vende la compra de plan. Apagado o con la v1, no viene.
   */
  planesDeLaOferta?: Record<string, FeatureGridOffer>
  /**
   * B2-S2 (Codex d3 plan r3 H5): `false` si la versión de la titular no se pudo leer entera (su estado, su versión o una de sus listas):
   * `planesDeLaOferta` quedó, en parte, al precio público. Completa, no viene.
   */
  versionesCompletas?: false
  entries: FeatureGridEntry[]
}

interface ContractRef {
  id: string
  planTier: string | null
  /** Ola r5 (coherencia r3 #7): un plan v2 pagado con tarjeta trae su `planId` y no un tier (`hybridQuote`). */
  planId?: string | null
  paidThrough: Date | null
  cancelAt: Date | null
}

const accessOf = (source: FeatureAccessSource, contract?: ContractRef): FeatureAccess => ({
  source,
  contractId: contract?.id ?? null,
  paidThrough: contract?.paidThrough?.toISOString() ?? null,
  cancelAt: contract?.cancelAt?.toISOString() ?? null,
})

/**
 * Where one function comes from. Order matters: founder, free for everyone, contact-only, a plan, a contract, bought alone.
 * A CONTACT function is quoted ("Cotizar"), never granted by a plan tier, even when the legacy tier rule would concede it.
 */
export function resolveFeatureAccess(
  entry: FeatureCatalogEntry,
  venue: {
    grandfathered: boolean
    plan: PlanDelNegocio
    repartos: Repartos
    contracts: Map<string, ContractRef>
    granted: ReadonlySet<string>
    /** Ola r3 #7: lo que dan los contratos locales vivos (prueba, prepago, cortesía); sólo con el interruptor prendido. */
    delPlanLocal?: ReadonlySet<string>
    /** Las que sólo viven por los 3 días después de su plan ({@link lasQueDaLaGracia}). */
    deLaGracia?: ReadonlySet<string>
  },
): FeatureAccess {
  if (venue.grandfathered) return accessOf('GRANDFATHERED')
  const code = entry.featureCode
  if (entry.offering === 'INCLUDED' || (code && (FREE_TIER_CODES as readonly string[]).includes(code))) return accessOf('FREE')
  const contract = code ? venue.contracts.get(code) : undefined
  if (entry.offering === 'CONTACT') return contract ? accessOf('CONTRACT', contract) : accessOf('NONE')
  if (!code) return accessOf('NONE')
  const incluida = () => elPlanIncluye(venue.plan, code, venue.repartos)
  const conSuFin = (access: FeatureAccess): FeatureAccess =>
    venue.deLaGracia?.has(code) && !incluida() ? { ...access, soloPorLaGracia: true } : access
  if (contract?.planTier || (PLANES_LIBRES_LISTOS && contract?.planId)) return conSuFin(accessOf('PLAN', contract))
  if (incluida()) return accessOf('PLAN')
  if (venue.delPlanLocal?.has(code)) return conSuFin(accessOf('PLAN'))
  if (contract) return accessOf('CONTRACT', contract)
  if (venue.granted.has(code)) return accessOf('STANDALONE')
  return accessOf('NONE')
}

/**
 * The 40 catalog functions for one venue: where each comes from and the cheapest offer its organization can buy now.
 * "Can buy" shares the purchase's commercial eligibility; the quote still revalidates everything in its transaction.
 */
export async function getHybridFeatureGrid(venueId: string): Promise<FeatureGrid> {
  const venue = await prisma.venue.findUnique({
    where: { id: venueId },
    select: { seatCapExempt: true, organization: { select: { id: true, createdAt: true, seatCapExempt: true } } },
  })
  if (!venue?.organization) throw new NotFoundError('Negocio no encontrado.')
  const organization = venue.organization
  const now = new Date()
  const vivas = { venueId, revokedAt: null, startsAt: { lte: now }, endsAt: { gt: now } }
  const [{ plan, repartos }, granted, grants, locales] = await Promise.all([
    planDelNegocio(venueId),
    getVenueGrantedFeatureCodes(venueId),
    prisma.capabilityGrant.findMany({
      where: { ...vivas, contractId: { not: null } },
      select: {
        featureCode: true,
        ...ORIGEN_DE_LA_CONCESION,
        contract: { select: { ...ORIGEN_DE_LA_CONCESION.contract.select, id: true, planTier: true, planId: true, paidThrough: true } },
      },
      orderBy: { id: 'asc' },
      take: 1001,
    }),
    // Ola r3 #7: con el interruptor prendido, las funciones de un plan local vivo vienen del plan, no «compradas aparte».
    PLANES_LIBRES_LISTOS
      ? prisma.capabilityGrant.findMany({
          where: { ...vivas, localContractId: { not: null } },
          select: { featureCode: true, ...ORIGEN_DE_LA_CONCESION },
          orderBy: { id: 'asc' },
          take: 1001,
        })
      : null,
  ])
  if (grants.length > 1000 || (locales?.length ?? 0) > 1000)
    throw new ConflictError('No pudimos revisar todos los accesos del negocio.', 'HYBRID_ACCESS_UNVERIFIED')
  const concesiones = [...grants, ...(locales ?? [])]
  const porTerminar: ReadonlySet<{ featureCode: string }> = await lasQueDaLaGracia(prisma, venueId, concesiones, now)
  const firmes = new Set(concesiones.filter(c => !porTerminar.has(c)).map(c => c.featureCode))
  // La que compró durante los 3 días de su plan viene de lo que compró: la que termina sola ya no cuenta.
  const cuenta = (c: { featureCode: string }) => !porTerminar.has(c) || !firmes.has(c.featureCode)
  const contracts = new Map<string, ContractRef>()
  for (const grant of grants.filter(cuenta))
    if (grant.contract && !contracts.has(grant.featureCode)) contracts.set(grant.featureCode, grant.contract)
  const context = {
    grandfathered: resolveGrandfathered(venue),
    plan,
    repartos,
    contracts,
    granted: new Set(granted),
    ...(locales ? { delPlanLocal: new Set(locales.filter(cuenta).map(l => l.featureCode)) } : {}),
    deLaGracia: new Set([...porTerminar].filter(cuenta).map(c => c.featureCode)),
  }

  const purchasesEnabled = process.env.HYBRID_BILLING_ENABLED === 'true'
  const { best, list, planes }: BestOffers = purchasesEnabled
    ? await bestOffersByProduct(organization, now)
    : { best: new Map(), list: new Map() }

  const vigenteReparto = repartoVigente(repartos)
  const deLaOferta = planes ? await conSuVersion(venueId, planes, now) : null
  return {
    catalogVersion,
    purchasesEnabled,
    plans: { PRO: best.get('PLAN:PRO') ?? null, PREMIUM: best.get('PLAN:PREMIUM') ?? null },
    planListOffers: { PRO: list.get('PLAN:PRO') ?? null, PREMIUM: list.get('PLAN:PREMIUM') ?? null },
    ...(deLaOferta ? { planesDeLaOferta: deLaOferta.planes } : {}),
    ...(deLaOferta && !deLaOferta.completas ? { versionesCompletas: false as const } : {}),
    entries: FEATURE_CATALOG.filter(entry => !RETIRADAS_DE_LA_VENTA.includes(entry.id)).map(entry => {
      const offer = (entry.featureCode && best.get(`FEATURE:${entry.featureCode}`)) || null
      const listOffer = (entry.featureCode && list.get(`FEATURE:${entry.featureCode}`)) || null
      return {
        id: entry.id,
        featureCode: entry.featureCode,
        names: entry.names,
        description: entry.description,
        category: entry.category,
        minimumTier: conPlanMinimo(entry, vigenteReparto).minimumTier,
        offering: entry.offering,
        access: resolveFeatureAccess(entry, context),
        offer,
        listOffer: listOffer && listOffer.publicationId !== offer?.publicationId ? listOffer : null,
      }
    }),
  }
}

/**
 * Ola r5 (E, coherencia r3 #6): `planesDeLaOferta` por id de plan y, en el plan del que este negocio es titular, la lista de la versión
 * de su contrato (lo que `cotizarPlan` le cotiza), junto al precio público. P1: siempre con su tope (aunque su publicación sea la de la
 * venta: un cambio sólo del precio anual reusa la mensual), y también si ese plan ya no se vende (retirado u oculto), marcado
 * `fueraDeVenta` (y `oculto` si sólo se vende con su liga); sólo a su titular. Los candidatos son los planes que pueden ser suyos (los que
 * nombra su estado y sus contratos con tarjeta cerrados que siguen en su gracia, filtrados en la base), nunca el catálogo entero, que sólo
 * crece. Sólo se muestra: si algo no se puede leer, queda lo que se vende, al precio público.
 */
async function conSuVersion(
  venueId: string,
  planes: Map<ProductKey, FeatureGridOffer>,
  now: Date,
): Promise<{ planes: Record<string, FeatureGridOffer>; completas: boolean }> {
  const porId: Record<string, FeatureGridOffer> = Object.fromEntries([...planes].map(([key, offer]) => [key.slice('PLAN:'.length), offer]))
  const conLaSuya: Record<string, FeatureGridOffer> = { ...porId }
  // B2-S2: un plan de pago de una versión siempre tiene sus dos listas (`planDePagoDe`); si falta una, o no se lee, se dice.
  let completas = true
  try {
    // Imports diferidos: el estado del plan y la compra de plan importan la compra híbrida, que importa esta cuadrícula.
    const [{ estadoDelPlan }, { ofertaDeLaTitular, planesConGraciaHibrida }, { listasDeLaVersion }] = await Promise.all([
      import('@/services/planesLibres/planQueManda'),
      import('@/services/planesLibres/pagoManual/cotizacion'),
      import('@/services/planesLibres/compraDePlan.service'),
    ])
    const [estado, enGracia, vigente] = await Promise.all([
      estadoDelPlan(venueId, now),
      planesConGraciaHibrida(prisma, venueId, now),
      vigenteV2ParaMostrar(),
    ])
    const candidatos = new Set(
      [estado.manda.planId, estado.alFin?.planId, estado.obligacion?.planId, ...enGracia].filter(
        (id): id is string => typeof id === 'string' && id !== 'FREE',
      ),
    )
    for (const id of candidatos) {
      const numero = await ofertaDeLaTitular(prisma, venueId, id, now, estado)
      if (numero === null) continue
      const listas = await listasDeLaVersion(prisma, numero)
      const oculto = !!vigente && planDe(aV2(vigente.definition), id)?.estado === 'OCULTO'
      for (const llave of [id, `${id}:YEARLY`]) {
        const publicationId = listas?.[llave]
        const publica = porId[llave]
        if (typeof publicationId !== 'string') {
          completas = false
          continue
        }
        const fila = await prisma.hybridOfferPublication.findFirst({
          where: { id: publicationId },
          select: { campaignId: true, name: true, definition: true, includedFeatureCodes: true },
        })
        const definicion = hybridOfferDefinition.safeParse(fila?.definition)
        if (!fila || !definicion.success || definicion.data.kind !== 'PLAN') {
          completas = false
          continue
        }
        const suVersion = {
          ofertaNumero: numero,
          publicationId,
          price: definicion.data.terms.price,
          includedFeatureCodes: fila.includedFeatureCodes,
          usuarios: definicion.data.usuarios ?? null,
        }
        conLaSuya[llave] = publica
          ? { ...publica, suVersion }
          : {
              // Su precio es el de la lista de su versión: `listPrice` lo dice, y el panel lo pinta «+ IVA» como los que se venden.
              ...offerView({ ...fila, publicationId, productKey: `PLAN:${llave}` as ProductKey }, definicion.data, suVersion.price),
              fueraDeVenta: true,
              ...(oculto ? { oculto } : {}),
              suVersion,
            }
      }
    }
  } catch (error) {
    logger.warn('feature-grid: no se pudo leer la versión de la titular; se muestra el precio público', {
      venueId,
      error: error instanceof Error ? error.message : String(error),
    })
    return { planes: porId, completas: false }
  }
  return { planes: conLaSuya, completas }
}
