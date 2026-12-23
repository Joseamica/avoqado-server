import { FEATURE_CATALOG, FEATURE_CATEGORIES, RETIRADAS_DE_LA_VENTA, type FeatureCatalogEntry } from '@/config/featureCatalog'
import logger from '@/config/logger'
import { BadRequestError, ConflictError } from '@/errors/AppError'
import { FREE_TIER_CODES } from '@/services/access/basePlan.service'
import { CODIGOS_EDITABLES, type RepartoDePlanes } from '@/services/access/repartoDePlanes'
import { repartoDeLaVigente } from '@/services/access/repartosDeLaOferta'
import { repartoDeDefinicion, versionQueCobra, type OfertaVigente } from '@/services/billing/planOffer'
import { planDePagoDe } from '@/services/billing/planOfferV2'
import { planPagadoPublico, type PrecioPublico } from '@/services/billing/planesPublicos'
import { PLANES_LIBRES_LISTOS } from '@/services/billing/planesLibresListos'
import prisma from '@/utils/prismaClient'
import { HYBRID_DEPENDENCIES } from './hybridDependencies'
import { listPriceBoard } from './hybridListPrice.service'

/**
 * The public price list of /presentacion/precios (spec 2026-10-26-presentacion-de-precios): what a prospect may see of the
 * SUPERADMIN «Precios» board, read live on every request so it never drifts from it. Prices are MXN with IVA included.
 */
export type PublicKind = 'SUELTA' | 'INCLUIDO' | 'SE_COTIZA'
export type PlanTier = 'PRO' | 'PREMIUM'
export interface PublicFeature {
  id: string
  name: string
  description: string
  category: string
  categoryLabel: string
  requirement: string | null
  requires: string[]
  kind: PublicKind
  price: number | null
  includedIn: PlanTier[]
}
export interface PublicPlan {
  tier: PlanTier
  name: string
  /** Pesos con IVA, el mensual (como siempre). */
  price: number
  // Planes editables (B4): sólo cuando la lista sale de una versión del editor. Mismos campos públicos que `planesPublicos`
  // (dinero en CENTAVOS, netos y con IVA); sin versión del editor no existen y la respuesta es la de hoy.
  displayName?: string
  monthly?: PrecioPublico
  annual?: PrecioPublico
  trialDays?: number
  requiresCard?: boolean
  onSale?: boolean
}
export interface PublicPriceList {
  plans: PublicPlan[]
  features: PublicFeature[]
  /**
   * Planes editables (B2, Task 10): el número de la versión del editor de la que salieron los planes. Sólo con una versión del editor;
   * la selección tiene que citar el mismo (`priceSelection`).
   */
  offerVersion?: number
  /**
   * Planes libres (ola r6, J): sólo con el interruptor y una v2 vigente, los DEMÁS planes de pago en venta (el mismo conjunto que
   * `planesPublicos`, sin Pro ni Premium, que siguen en `plans`): su nombre, su mensual con IVA en pesos y las funciones de esta lista
   * que trae. La mejor opción los cuenta. Campo aparte: la página de hoy sólo entiende Pro y Premium en `plans`.
   */
  planesLibres?: { id: string; name: string; price: number; includes: string[] }[]
}
export interface PriceOption {
  /** 'SUELTO', 'PRO', 'PREMIUM' o (ola r6, J) el id de un plan de `planesLibres`. */
  kind: 'SUELTO' | PlanTier | (string & {})
  totalCents: number
  /** Loose functions paid on top of the plan (the plan does not sell them). */
  extras: string[]
}
export interface PriceSelection {
  /** What was ticked plus its paid requirements, in list order. */
  chosen: PublicFeature[]
  addedByRequirement: string[]
  /** «Se cotiza»: never summed. */
  quoted: PublicFeature[]
  options: PriceOption[]
  best: PriceOption
  savingsCents: number
  /** B4 r3 #6: el nombre de cada plan en la MISMA lista que calculó los importes (el de la v2 si la hay). Sólo para escribirlo en el correo. */
  planNames?: Record<string, string>
}

/** The names of the SUPERADMIN «Precios» screen (avoqado-superadmin/src/shared/lib/feature-categories.ts), in its order. */
export const CATEGORY_LABELS: Record<string, string> = {
  sell: 'Cobrar y vender',
  customers: 'Clientes',
  inventory: 'Inventario',
  money: 'Dinero y reportes',
  team: 'Tu equipo',
  ai: 'Asistente y conexión',
  custom: 'A la medida',
}

export class PriceListChangedError extends BadRequestError {
  constructor() {
    super('Un módulo cambió o ya no está disponible. Recarga la página.', 'PRICE_LIST_CHANGED')
  }
}

/** La pestaña se abrió con otra versión de la oferta (o sin ella): 409 con el código y el texto de hoy, que la página ya recarga. */
export class PriceListVersionChangedError extends ConflictError {
  constructor() {
    super('Un módulo cambió o ya no está disponible. Recarga la página.', 'PRICE_LIST_CHANGED')
  }
}

const TIERS: PlanTier[] = ['PRO', 'PREMIUM']
const cents = (price: number) => Math.round(price * 100)

/** From the catalog entry, not `notEditableReason`: there a code-less BASE_* entry reads SYSTEM before FREE. */
function kindOf(entry: FeatureCatalogEntry, reparto: RepartoDePlanes): PublicKind {
  if (entry.offering === 'CONTACT') return 'SE_COTIZA'
  // Un editable es INCLUIDO sólo si la vigente lo da en Gratis (sea cual sea lo que diga su ficha).
  if (entry.featureCode && CODIGOS_EDITABLES.includes(entry.featureCode))
    return reparto.FREE.includes(entry.featureCode) ? 'INCLUIDO' : 'SUELTA'
  if (entry.minimumTier === 'FREE' || entry.offering === 'INCLUDED') return 'INCLUIDO'
  if (entry.featureCode && (FREE_TIER_CODES as readonly string[]).includes(entry.featureCode)) return 'INCLUIDO'
  return 'SUELTA'
}

/** What each plan's list on sale sells today: a publication freezes its composition (`planListCompositionGap`). */
async function publishedPlanCodes(): Promise<Map<PlanTier, Set<string>>> {
  const lists = await prisma.hybridCampaign.findMany({
    where: { purpose: 'LIST', listProductKey: { in: TIERS.map(tier => `PLAN:${tier}`) } },
    select: { listProductKey: true, currentPublicationId: true },
    take: TIERS.length,
  })
  const ids = lists.flatMap(list => (list.currentPublicationId ? [list.currentPublicationId] : []))
  const publications = ids.length
    ? await prisma.hybridOfferPublication.findMany({
        where: { id: { in: ids } },
        select: { id: true, includedFeatureCodes: true },
        take: ids.length,
      })
    : []
  const codes = new Map(publications.map(p => [p.id, p.includedFeatureCodes]))
  return new Map(
    lists.map(list => [list.listProductKey!.slice('PLAN:'.length) as PlanTier, new Set(codes.get(list.currentPublicationId ?? '') ?? [])]),
  )
}

/**
 * La versión del editor que arma los planes (`versionQueCobra()`), o `null`. Leer la oferta nunca tumba la lista pública (b2-r8 #10):
 * si falla (p. ej. una v1 dañada), `null` con un aviso, y la lista de hoy.
 */
async function versionDelEditorSinRomper(): Promise<OfertaVigente | null> {
  try {
    return await versionQueCobra()
  } catch (error) {
    logger.warn('Lista de precios: no se pudo leer la oferta de los planes; se arma la de hoy, del tablero', {
      error: error instanceof Error ? error.message : String(error),
    })
    return null
  }
}

interface PlanesDeLaLista {
  plans: PublicPlan[]
  composition: Map<PlanTier, Set<string>>
  /** Ola r6 (J): los demás planes de pago en venta de la v2, con planes libres. */
  otros?: { id: string; name: string; price: number; editables: string[]; composition: Set<string> }[]
}

/** ¿El plan trae la función? Un editable, por las funciones del plan; las demás, por la composición de su publicación. */
const trae = (entry: FeatureCatalogEntry, editables: readonly string[], composicion: Set<string> | undefined): boolean =>
  !!entry.featureCode &&
  (CODIGOS_EDITABLES.includes(entry.featureCode) ? editables.includes(entry.featureCode) : !!composicion?.has(entry.featureCode))

/**
 * Planes editables (B2, Task 10, b2-r1 #12): los planes de UNA foto de la versión, por su id (sus filas no cambian): el precio mensual
 * con IVA de su definición (en pesos), su nombre, y la composición de las publicaciones de su `hybridPublicationIds` (también
 * inmutables). Un plan fuera de venta no sale. Un plan en venta cuya publicación no se encuentra tampoco: no se puede decir qué
 * incluye (aviso; no debería pasar, el publicador exige las dos listas antes de mover el puntero).
 */
async function planesDeLaVersion(vigente: OfertaVigente): Promise<PlanesDeLaLista> {
  const fila = vigente.versionId
    ? await prisma.planOfferVersion.findUnique({ where: { id: vigente.versionId }, select: { hybridPublicationIds: true } })
    : null
  const ligadas = (fila?.hybridPublicationIds ?? null) as Record<string, unknown> | null
  const idDe = (planId: string): string | null => {
    const id = ligadas?.[planId]
    return typeof id === 'string' ? id : null
  }
  // Ola r6 (J): con planes libres, también los demás planes de pago EN VENTA de la v2 (el mismo conjunto que `planesPublicos`).
  const { definition } = vigente
  const otros =
    PLANES_LIBRES_LISTOS && definition.schemaVersion === 2
      ? [...definition.planes]
          .sort((a, b) => a.rango - b.rango)
          .filter(p => !(TIERS as string[]).includes(p.id) && p.estado === 'EN_VENTA' && p.monthly && p.annual)
      : []
  const ids = [...TIERS, ...otros.map(p => p.id)].flatMap(id => idDe(id) ?? [])
  const publications = ids.length
    ? await prisma.hybridOfferPublication.findMany({
        where: { id: { in: ids } },
        select: { id: true, includedFeatureCodes: true },
        take: ids.length,
      })
    : []
  const codes = new Map(publications.map(p => [p.id, p.includedFeatureCodes]))
  const plans: PublicPlan[] = []
  const composition = new Map<PlanTier, Set<string>>()
  for (const tier of TIERS) {
    const plan = planDePagoDe(vigente.definition, tier)
    if (plan.estado !== 'EN_VENTA') continue
    const id = idDe(tier)
    const incluidas = id ? codes.get(id) : undefined
    if (!incluidas) {
      logger.warn('Lista de precios: la versión vigente no trae la lista híbrida de un plan en venta; ese plan no se ofrece', {
        tier,
        versionId: vigente.versionId,
        number: vigente.number,
      })
      continue
    }
    // Los términos salen de la MISMA definición ya leída (una sola foto), por la misma copia pública que `planesPublicos`.
    const publico = planPagadoPublico(plan)
    plans.push({
      tier,
      name: plan.displayName,
      price: plan.monthly.grossCents / 100,
      displayName: publico.displayName,
      monthly: publico.monthly,
      annual: publico.annual,
      trialDays: publico.trialDays,
      requiresCard: publico.requiresCard,
      onSale: publico.onSale,
    })
    composition.set(tier, new Set(incluidas))
  }
  const deLaV2: NonNullable<PlanesDeLaLista['otros']> = []
  for (const plan of otros) {
    const id = idDe(plan.id)
    const incluidas = id ? codes.get(id) : undefined
    if (!incluidas) {
      logger.warn('Lista de precios: la versión vigente no trae la lista híbrida de un plan en venta; ese plan no se ofrece', {
        planId: plan.id,
        versionId: vigente.versionId,
        number: vigente.number,
      })
      continue
    }
    const editables = [...plan.features]
    deLaV2.push({ id: plan.id, name: plan.displayName, price: plan.monthly!.grossCents / 100, editables, composition: new Set(incluidas) })
  }
  return { plans, composition, ...(deLaV2.length ? { otros: deLaV2 } : {}) }
}

export async function getPublicPriceList(): Promise<PublicPriceList> {
  // Planes editables (B2, Task 10): con una versión del editor los planes salen de una sola foto de ella; las funciones sueltas, del
  // tablero. Sin ella (o si leer la oferta falla), todo del tablero, como hoy.
  const vigente = await versionDelEditorSinRomper()
  // Precios e inclusión de UNA sola foto: con una versión del editor, el reparto sale de la MISMA definición que los precios (no de la
  // caché de 30 s del acceso, que podía enseñar el precio nuevo de Pro con lo que incluía antes; ruling de la revisión de Task 11).
  const [reparto, board, composition, deLaVersion] = await Promise.all([
    vigente ? repartoDeDefinicion(vigente.definition) : repartoDeLaVigente(),
    listPriceBoard(),
    vigente ? null : publishedPlanCodes(),
    vigente ? planesDeLaVersion(vigente) : null,
  ])
  const onSale = new Map(board.filter(r => r.status === 'ACTIVE' && r.price !== null).map(r => [r.productKey, r.price as number]))
  const foto: PlanesDeLaLista = deLaVersion ?? {
    plans: TIERS.flatMap(tier => {
      const price = onSale.get(`PLAN:${tier}`)
      return price === undefined ? [] : [{ tier, name: tier === 'PRO' ? 'Pro' : 'Premium', price }]
    }),
    composition: composition ?? new Map(),
  }
  const plans = foto.plans
  const order = (category: string) => (FEATURE_CATEGORIES as readonly string[]).indexOf(category)
  const features = FEATURE_CATALOG.filter(entry => !RETIRADAS_DE_LA_VENTA.includes(entry.id))
    .sort((a, b) => order(a.category) - order(b.category))
    .flatMap((entry): PublicFeature[] => {
      const kind = kindOf(entry, reparto)
      const price = kind === 'SUELTA' ? onSale.get(`FEATURE:${entry.featureCode ?? entry.id}`) : null
      if (price === undefined) return [] // paused or without a price: not for sale loose today
      return [
        {
          id: entry.id,
          name: entry.name,
          description: entry.description,
          category: entry.category,
          categoryLabel: CATEGORY_LABELS[entry.category] ?? entry.category,
          requirement: entry.requirement,
          requires: entry.featureCode ? [...(HYBRID_DEPENDENCIES[entry.featureCode] ?? [])] : [],
          kind,
          price,
          includedIn: plans.filter(p => trae(entry, reparto[p.tier], foto.composition.get(p.tier))).map(p => p.tier),
        },
      ]
    })
  // Codex plan-r1 #1: a loose function whose paid requirement is not on sale cannot be bought today. Showing it would
  // sum its price without the requirement's, so it leaves the list too (repeat: a requirement may itself fall out).
  let sellable = features
  for (let changed = true; changed; ) {
    const loose = new Set(sellable.filter(f => f.kind === 'SUELTA').map(f => f.id))
    const next = sellable.filter(f => f.kind !== 'SUELTA' || f.requires.every(id => loose.has(id)))
    changed = next.length !== sellable.length
    sellable = next
  }
  const entradas = new Map(FEATURE_CATALOG.map(entry => [entry.id, entry]))
  const planesLibres = foto.otros?.map(p => ({
    id: p.id,
    name: p.name,
    price: p.price,
    includes: sellable.filter(f => trae(entradas.get(f.id)!, p.editables, p.composition)).map(f => f.id),
  }))
  return {
    plans,
    features: sellable,
    ...(vigente ? { offerVersion: vigente.number } : {}),
    ...(planesLibres ? { planesLibres } : {}),
  }
}

/**
 * The money of the «B» option, in integer cents. The page mirrors it only to paint; the e-mail uses this one.
 * Loose = Σ ticked loose functions (and their paid requirements); each plan = its price + the loose ones it does not sell.
 * The cheapest wins; ties go to the first of SUELTO, PRO, PREMIUM. `offerVersion` is the one the tab read (`list.offerVersion`).
 */
export function priceSelection(list: PublicPriceList, ids: string[], offerVersion?: number): PriceSelection {
  // Planes editables (B2, Task 10): una lista que cita su versión exige la misma, entera (una pestaña vieja, sin ella o con otra, 409 y
  // recarga). Una lista sin versión (sin versión del editor) ignora lo que llegue (b2-r3 #8), salvo una versión del editor (entero ≥ 2):
  // esa pestaña vio planes que ya no se arman (la versión se dañó o se apagó) y recarga en vez de mandar a ventas otra oferta (b5b-r2 #2).
  if (list.offerVersion !== undefined && (!Number.isInteger(offerVersion) || offerVersion !== list.offerVersion))
    throw new PriceListVersionChangedError()
  if (list.offerVersion === undefined && Number.isSafeInteger(offerVersion) && (offerVersion as number) >= 2)
    throw new PriceListVersionChangedError()
  const byId = new Map(list.features.map(f => [f.id, f]))
  if (new Set(ids).size !== ids.length) throw new PriceListChangedError()
  const picked = new Set<string>()
  const add = (id: string) => {
    const feature = byId.get(id)
    if (!feature || picked.has(id) || feature.kind !== 'SUELTA') return
    picked.add(id)
    feature.requires.forEach(add)
  }
  for (const id of ids) {
    const feature = byId.get(id)
    if (!feature || feature.kind === 'INCLUIDO') throw new PriceListChangedError()
    if (feature.kind === 'SUELTA') add(id)
  }
  const chosen = list.features.filter(f => picked.has(f.id))
  const quoted = list.features.filter(f => f.kind === 'SE_COTIZA' && ids.includes(f.id))
  const sum = (features: PublicFeature[]) => features.reduce((total, f) => total + cents(f.price!), 0)
  const options: PriceOption[] = [
    { kind: 'SUELTO', totalCents: sum(chosen), extras: [] },
    ...list.plans.map(plan => {
      const extras = chosen.filter(f => !f.includedIn.includes(plan.tier))
      return { kind: plan.tier, totalCents: cents(plan.price) + sum(extras), extras: extras.map(f => f.id) }
    }),
    // Ola r6 (J): los demás planes en venta de la v2, con planes libres (nunca se recomienda algo más caro que uno a la venta).
    ...(list.planesLibres ?? []).map(plan => {
      const extras = chosen.filter(f => !plan.includes.includes(f.id))
      return { kind: plan.id, totalCents: cents(plan.price) + sum(extras), extras: extras.map(f => f.id) }
    }),
  ]
  const best = options.reduce((min, option) => (option.totalCents < min.totalCents ? option : min))
  return {
    chosen,
    addedByRequirement: chosen.filter(f => !ids.includes(f.id)).map(f => f.id),
    quoted,
    options,
    best,
    savingsCents: options[0].totalCents - best.totalCents,
    planNames: {
      PRO: list.plans.find(p => p.tier === 'PRO')?.name ?? 'Pro',
      PREMIUM: list.plans.find(p => p.tier === 'PREMIUM')?.name ?? 'Premium',
      ...Object.fromEntries((list.planesLibres ?? []).map(p => [p.id, p.name])),
    },
  }
}
