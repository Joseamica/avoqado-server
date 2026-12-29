import { Prisma } from '@prisma/client'
import { FEATURE_CATALOG, type FeatureCatalogEntry } from '@/config/featureCatalog'
import logger from '@/config/logger'
import { BadRequestError, ConflictError, NotFoundError } from '@/errors/AppError'
import { FREE_TIER_CODES } from '@/services/access/basePlan.service'
import prisma from '@/utils/prismaClient'
import { utcTs } from '@/utils/sqlDates'
import { exigirSinVersionDeLaOferta } from '@/services/billing/planOffer'
import { nombresDeLosPlanes, vigenteV2ParaMostrar } from '@/services/billing/nombresDeLosPlanes'
import { audit, changed } from './hybridCampaign.service'
import { compileHybridPublication, type FuncionesDeLaOferta } from './hybridOffer.service'
import { hybridOfferDefinition, type HybridOfferDefinition } from './hybridOffer.schema'
import { assertPriceRuleForList } from './hybridPriceRule'
import { ensureHybridPublicationPrices } from './hybridPrices'
import {
  BASIC_PLAN_KEY,
  identidadDeLaListaDelPlan,
  llaveDeLaListaDelPlan,
  lockProducts,
  priceTransaction,
  productKeySql,
  type IntervaloDelPlan,
  type ProductKey,
} from './hybridProduct'

export interface ListPriceRow {
  productKey: string
  featureCode: string | null
  planTier: 'PRO' | 'PREMIUM' | null
  name: string
  category: string
  minimumTier: string | null
  editable: boolean
  notEditableReason: 'FREE' | 'CONTACT' | 'SYSTEM' | 'PLAN_PHASE_2' | null
  campaignId: string | null
  revision: number | null
  status: 'ACTIVE' | 'PAUSED' | null
  price: number | null
  pendingPrice: number | null
  /** «% de descuento» groups on sale over this product (spec §6.1): after a list change they need «Recalcular». */
  activeGroups: { id: string; name: string; revision: number }[]
}
type ProductRow = Pick<ListPriceRow, 'productKey' | 'featureCode' | 'planTier' | 'name' | 'category' | 'minimumTier' | 'notEditableReason'>

function notEditableReason(entry: FeatureCatalogEntry): ListPriceRow['notEditableReason'] {
  if (entry.offering === 'CONTACT') return 'CONTACT'
  if (!entry.featureCode) return 'SYSTEM'
  if (entry.offering === 'INCLUDED' || (FREE_TIER_CODES as readonly string[]).includes(entry.featureCode)) return 'FREE'
  return null
}

/** Every product of the «Precios» screen: the 48 catalog entries, then both plans (their price is phase 2). */
const PRODUCTS: readonly ProductRow[] = [
  ...FEATURE_CATALOG.map(entry => ({
    productKey: `FEATURE:${entry.featureCode ?? entry.id}`,
    featureCode: entry.featureCode,
    planTier: null,
    name: entry.name,
    category: entry.category,
    minimumTier: entry.minimumTier,
    notEditableReason: notEditableReason(entry),
  })),
  ...(['PRO', 'PREMIUM'] as const).map(tier => ({
    productKey: `PLAN:${tier}`,
    featureCode: null,
    planTier: tier,
    name: tier === 'PRO' ? 'Pro' : 'Premium',
    category: 'plan',
    minimumTier: tier,
    notEditableReason: 'PLAN_PHASE_2' as const,
  })),
]

/** The 38 CONFIGURABLE functions with a code: the only products whose list price is edited here (spec §4.2). */
export const LISTABLE_FEATURE_CODES: string[] = PRODUCTS.filter(p => p.featureCode && !p.notEditableReason).map(p => p.featureCode!)

const priceOf = (definition: Prisma.JsonValue) => hybridOfferDefinition.parse(definition).terms.price

/** The two plan lists. Since the plan offer has a version, only its publisher writes them (planes editables B1, design §15). */
const PLAN_LIST_KEYS: readonly string[] = ['PLAN:PRO', 'PLAN:PREMIUM']
const isPlanList = (key: string) => PLAN_LIST_KEYS.includes(key)

/**
 * 409 `PLAN_OFFER_OWNS_PLAN_LISTS` for a plan list once the plan offer has a version; other products pass untouched (and
 * read nothing). With `tx`, call it AFTER `lockProducts`: a writer that passed the quick check before the seed is still
 * refused inside its own transaction.
 */
async function refusePlanListOnceOfferOwnsIt(key: string, context: string, tx?: Prisma.TransactionClient) {
  if (isPlanList(key)) await exigirSinVersionDeLaOferta(context, tx)
}

/**
 * The groups with an ACTIVE, still-in-force generated promotion over each product, in creation order: one bounded query for
 * the whole board, filtered by product in SQL (`productKeySql`, as the list-price rule does).
 * ponytail: LIMIT 1000 (≈ 31 functions × 32 groups on sale at once); page it per product if that ever gets close.
 */
async function activeGroupsByKey(keys: string[]): Promise<Map<string, ListPriceRow['activeGroups']>> {
  const rows = await prisma.$queryRaw<{ productKey: string; id: string; name: string; revision: number }[]>`
    SELECT DISTINCT ${productKeySql('p')} AS "productKey", g.id, g.name, g.revision, g."createdAt"
    FROM "HybridCampaign" c
    JOIN "HybridOfferPublication" p ON p.id = c."currentPublicationId"
    JOIN "HybridPromotionGroup" g ON g.id = c."promotionGroupId"
    WHERE c.purpose = 'PROMOTION' AND c.status = 'ACTIVE' AND c."endsAt" > ${utcTs(new Date())}
      AND ${productKeySql('p')} IN (${Prisma.join(keys)})
    ORDER BY g."createdAt", g.id
    LIMIT 1000`
  const byKey = new Map<string, ListPriceRow['activeGroups']>()
  for (const { productKey, id, name, revision } of rows) byKey.set(productKey, [...(byKey.get(productKey) ?? []), { id, name, revision }])
  return byKey
}

/** Rows for these products, reading only their lists, those lists' current/pending publications and the groups over them. */
async function rowsFor(products: readonly ProductRow[]): Promise<ListPriceRow[]> {
  const lists = await prisma.hybridCampaign.findMany({
    where: { purpose: 'LIST', listProductKey: { in: products.map(p => p.productKey) } },
    select: { id: true, listProductKey: true, revision: true, status: true, currentPublicationId: true, pendingPublicationId: true },
    take: 64,
  })
  const ids = lists.flatMap(list => [list.currentPublicationId, list.pendingPublicationId].filter((id): id is string => !!id))
  const publications = ids.length
    ? await prisma.hybridOfferPublication.findMany({ where: { id: { in: ids } }, select: { id: true, definition: true }, take: ids.length })
    : []
  const prices = new Map(publications.map(publication => [publication.id, priceOf(publication.definition)]))
  const priceAt = (id: string | null | undefined) => (id ? (prices.get(id) ?? null) : null)
  const byKey = new Map(lists.map(list => [list.listProductKey, list]))
  const groups = await activeGroupsByKey(products.map(p => p.productKey))
  return products.map(product => {
    const list = byKey.get(product.productKey)
    return {
      ...product,
      editable: product.notEditableReason === null,
      campaignId: list?.id ?? null,
      revision: list?.revision ?? null,
      status: list?.status === 'ACTIVE' || list?.status === 'PAUSED' ? list.status : null,
      price: priceAt(list?.currentPublicationId),
      pendingPrice: priceAt(list?.pendingPublicationId),
      activeGroups: groups.get(product.productKey) ?? [],
    }
  })
}

/** The Plan Básico row: read like any list row, but it is not on the «Precios» board (PRODUCTS) and has no list-price rule. */
const BASIC_PRODUCT: ProductRow = {
  productKey: BASIC_PLAN_KEY,
  featureCode: null,
  planTier: null,
  name: 'Plan Básico',
  category: 'plan',
  minimumTier: null,
  notEditableReason: null,
}

async function rowOf(productKey: string): Promise<ListPriceRow> {
  const product = [...PRODUCTS, BASIC_PRODUCT].find(p => p.productKey === productKey)
  if (!product) throw new NotFoundError('Producto no encontrado.', 'HYBRID_LIST_NOT_FOUND')
  return (await rowsFor([product]))[0]
}

export async function listPriceBoard(): Promise<ListPriceRow[]> {
  const filas = await rowsFor(PRODUCTS)
  // A8: con una vigente v2, el nombre visible de Pro y Premium es el de esa versión; con la v1 (o sin versión), «Pro» / «Premium» de la
  // constante. Sólo el tablero lo lee: las demás lecturas de una fila no abren la oferta (la negativa rápida de B1 no la lee).
  if (!(await vigenteV2ParaMostrar())) return filas
  const nombres = await nombresDeLosPlanes()
  return filas.map(f => (f.planTier ? { ...f, name: nombres[f.planTier] } : f))
}

type ListForFinalize = { id: string; currentPublicationId: string | null; status: string }

/**
 * The CAS of spec §4.2 step 4 (caller holds the product lock): the pending publication goes on sale only if the list is still
 * at `expectedRevision` with that very publication pending. False when another write won. Only the first price activates the
 * list: one someone paused stays paused.
 */
async function putPendingOnSaleIn(tx: Prisma.TransactionClient, list: ListForFinalize, publicationId: string, expectedRevision: number) {
  const moved = await tx.hybridCampaign.updateMany({
    where: { id: list.id, purpose: 'LIST', revision: expectedRevision, pendingPublicationId: publicationId },
    data: {
      currentPublicationId: publicationId,
      pendingPublicationId: null,
      revision: { increment: 1 },
      ...(list.currentPublicationId === null && list.status === 'DRAFT' ? { status: 'ACTIVE' as const } : {}),
    },
  })
  return moved.count === 1
}

/** After the CAS: promotions activated since the save were checked against the old price, the new one must hold too; then the audit. */
async function afterPutOnSaleIn(
  tx: Prisma.TransactionClient,
  key: ProductKey,
  list: ListForFinalize,
  publicationId: string,
  staffId: string,
) {
  const after = priceOf((await tx.hybridOfferPublication.findUniqueOrThrow({ where: { id: publicationId } })).definition)
  if (key !== BASIC_PLAN_KEY) await assertPriceRuleForList(tx, key, after)
  const before = list.currentPublicationId
    ? priceOf((await tx.hybridOfferPublication.findUniqueOrThrow({ where: { id: list.currentPublicationId } })).definition)
    : null
  await audit(tx, list.id, staffId, 'HYBRID_LIST_PRICE_SAVED', { productKey: key, before, after, publicationId })
}

/**
 * Step 4 of spec §4.2: the pointer moves only if the list is still at the revision that created this pending publication.
 * A newer save bumped it, so a late finalize of an older price fails and the pointer never goes back.
 */
async function finalizeListPublication(key: ProductKey, listId: string, publicationId: string, expectedRevision: number, staffId: string) {
  await priceTransaction(async tx => {
    await lockProducts(tx, [key])
    // A pending price prepared before the plan offer was seeded never goes on sale afterwards.
    await refusePlanListOnceOfferOwnsIt(key, 'finalizeListPublication', tx)
    const list = await tx.hybridCampaign.findUniqueOrThrow({ where: { id: listId } })
    if (!(await putPendingOnSaleIn(tx, list, publicationId, expectedRevision))) {
      // A double-clicked retry: the other one already put this very price on sale.
      if (list.currentPublicationId === publicationId) return
      throw new ConflictError('Hay un cambio de precio más reciente.', 'HYBRID_LIST_SUPERSEDED')
    }
    await afterPutOnSaleIn(tx, key, list, publicationId, staffId)
  })
}

/** Step 3: prepare Stripe outside any transaction; on failure the old price keeps selling and the new one stays pending. */
async function preparePublicationPrices(key: ProductKey, publicationId: string) {
  try {
    await ensureHybridPublicationPrices(publicationId)
  } catch (error) {
    logger.warn('List price preparation failed', {
      productKey: key,
      publicationId,
      error: error instanceof Error ? error.message : String(error),
    })
    // The row is a convenience for the screen: failing to read it must not replace the Stripe error the caller acts on.
    let row: ListPriceRow | undefined
    try {
      row = await rowOf(key)
    } catch {
      row = undefined
    }
    throw new ConflictError(
      'No pudimos preparar el precio en Stripe. El precio anterior se sigue vendiendo; reintenta.',
      'HYBRID_LIST_PREPARING',
      row,
    )
  }
}

/** Steps 3–4: prepare Stripe outside any transaction, then finalize; on failure the old price keeps selling and the new one stays pending. */
async function prepareAndFinalize(key: ProductKey, listId: string, publicationId: string, revision: number, staffId: string) {
  await preparePublicationPrices(key, publicationId)
  await finalizeListPublication(key, listId, publicationId, revision, staffId)
  return rowOf(key)
}

type CompiledPublication = ReturnType<typeof compileHybridPublication>

/**
 * Steps 1–2 of spec §4.2, inside the caller's transaction and after its product lock: the price rule, the LIST if missing,
 * then a publication marked pending by CAS. `name`, when given, names the publication and renames the list (Plan Básico, and
 * a plan list whose version renamed the plan); `lost` answers a lost CAS.
 */
async function createPendingIn(
  tx: Prisma.TransactionClient,
  product: ProductRow,
  compiled: CompiledPublication,
  found: { id: string; revision: number; name: string } | null,
  staffId: string,
  name: string | undefined,
  lost: () => never,
) {
  const key = product.productKey as ProductKey
  // The Plan Básico is not a catalog product: no promotion is ever priced against it.
  if (key !== BASIC_PLAN_KEY) await assertPriceRuleForList(tx, key, compiled.definition.terms.price)
  const tail = key === BASIC_PLAN_KEY ? 'PLAN_BASICO' : (product.featureCode ?? `PLAN_${product.planTier}`)
  // Planes libres (A5): la lista de un plan toma sus identidades de su plan y su intervalo (la mensual de Pro y Premium, las de hoy).
  const def = compiled.definition
  const plan = def.kind === 'PLAN' ? identidadDeLaListaDelPlan((def.planId ?? def.planTier)!, def.terms.interval) : null
  if (plan && plan.key !== key) throw new Error(`createPendingIn: la publicación es de ${plan.key}, no de ${key}`)
  const list =
    found ??
    (await tx.hybridCampaign.create({
      data: {
        purpose: 'LIST',
        listProductKey: key,
        code: plan ? plan.code : `L_${tail}`.slice(0, 32),
        slug: plan ? plan.slug : key === BASIC_PLAN_KEY ? 'plan-basico' : `lista-${tail.toLowerCase().replace(/_/g, '-')}`,
        // The publication (and so the Stripe Product, whose name is permanent, and the customer's quote lines and
        // contracts) takes this name: a plan list reads «Plan Pro» / «Plan Premium», never like the classic plan
        // products «Pro» / «Premium».
        name: name ?? (product.planTier ? `Plan ${product.name}` : product.name),
        startsAt: new Date(),
        endsAt: null,
        capacity: null,
        audience: 'ALL',
        listed: true,
        status: 'DRAFT',
        draftDefinition: compiled.definition as Prisma.InputJsonValue,
        createdById: staffId,
      },
    }))
  // version = revision: every publication bumps the revision in this same transaction, so (campaignId, version) stays unique.
  const publication = await tx.hybridOfferPublication.create({
    data: {
      ...compiled,
      definition: compiled.definition as Prisma.InputJsonValue,
      campaignId: list.id,
      version: list.revision,
      name: name ?? list.name,
      createdById: staffId,
    },
  })
  const claimed = await tx.hybridCampaign.updateMany({
    where: { id: list.id, revision: list.revision },
    data: {
      pendingPublicationId: publication.id,
      revision: { increment: 1 },
      draftDefinition: compiled.definition as Prisma.InputJsonValue,
      ...(name ? { name } : {}),
    },
  })
  if (claimed.count !== 1) lost()
  return { listId: list.id, publicationId: publication.id, revision: list.revision + 1 }
}

/** Steps 1–2 of spec §4.2 under the product lock: create the LIST if missing, then a publication marked pending. */
async function saveList(product: ProductRow, definition: unknown, expectedRevision: number | null, staffId: string, basicName?: string) {
  const key = product.productKey as ProductKey
  const compiled = compileHybridPublication(definition)
  const pending = await priceTransaction(async tx => {
    await lockProducts(tx, [key])
    // The seed takes these same product locks: a writer that passed the quick check before it prepares nothing after it.
    await refusePlanListOnceOfferOwnsIt(key, 'saveList', tx)
    const found = await tx.hybridCampaign.findFirst({ where: { purpose: 'LIST', listProductKey: key } })
    if ((found?.revision ?? null) !== expectedRevision) changed()
    return createPendingIn(tx, product, compiled, found, staffId, basicName, changed)
  })
  return prepareAndFinalize(key, pending.listId, pending.publicationId, pending.revision, staffId)
}

/** Saving a list price never needs HYBRID_BILLING_ENABLED: that flag closes quoting and accepting, not the catalog. */
export async function saveListPrice(
  input: { productKey: string; price: number; expectedRevision: number | null },
  staffId: string,
): Promise<ListPriceRow> {
  const { product, definition } = juzgarPrecioDeLista(input)
  return saveList(product, definition, input.expectedRevision, staffId)
}

/** El producto y su definición con ese precio, si se puede guardar. */
export function juzgarPrecioDeLista(input: { productKey: string; price: number }) {
  const product = PRODUCTS.find(p => p.productKey === input.productKey)
  if (!product?.featureCode || product.notEditableReason)
    throw new BadRequestError('Este producto no admite precio de lista en esta pantalla.', 'HYBRID_LIST_NOT_EDITABLE')
  const parsed = hybridOfferDefinition.safeParse({
    schemaVersion: 1,
    kind: 'FEATURES',
    featureCodes: [product.featureCode],
    terms: {
      currency: 'MXN',
      interval: 'MONTHLY',
      price: input.price,
      taxIncluded: true,
      promotionCycles: null,
      renewal: { kind: 'SAME_PRICE' },
    },
  })
  if (!parsed.success) throw new BadRequestError(parsed.error.issues.map(issue => issue.message).join('. '), 'HYBRID_LIST_INVALID')
  return { product, definition: parsed.data }
}

/**
 * Saves and publishes the single Plan Básico (a FEATURES list marked `basicPlan`) through the list machinery: product lock,
 * `expectedRevision` check, a new pending publication per change, Stripe, finalize. `price` arrives WITH IVA.
 */
export async function saveBasicPlan(
  input: { name: string; featureCodes: string[]; price: number; seatCap: number | null; expectedRevision: number | null },
  staffId: string,
): Promise<ListPriceRow> {
  const name = typeof input.name === 'string' ? input.name.trim() : ''
  if (name.length < 3 || name.length > 120)
    throw new BadRequestError('El nombre debe tener entre 3 y 120 caracteres.', 'HYBRID_BASIC_INVALID')
  const configurable = new Set(FEATURE_CATALOG.filter(e => e.offering === 'CONFIGURABLE' && e.featureCode).map(e => e.featureCode!))
  const bad = [...new Set(input.featureCodes)].filter(code => !configurable.has(code))
  if (bad.length)
    throw new BadRequestError(`Estas funciones no se pueden incluir en el Plan Básico: ${bad.join(', ')}.`, 'HYBRID_BASIC_FEATURES')
  const parsed = hybridOfferDefinition.safeParse({
    schemaVersion: 1,
    kind: 'FEATURES',
    basicPlan: true,
    featureCodes: input.featureCodes,
    seatCap: input.seatCap,
    terms: {
      currency: 'MXN',
      interval: 'MONTHLY',
      price: input.price,
      taxIncluded: true,
      promotionCycles: null,
      renewal: { kind: 'SAME_PRICE' },
    },
  })
  if (!parsed.success) throw new BadRequestError(parsed.error.issues.map(issue => issue.message).join('. '), 'HYBRID_BASIC_INVALID')
  const row = await saveList(BASIC_PRODUCT, parsed.data, input.expectedRevision, staffId, name)
  await prisma.activityLog.create({
    data: {
      staffId,
      action: 'HYBRID_BASIC_PLAN_SAVED',
      entity: 'HybridCampaign',
      entityId: row.campaignId!,
      data: { revision: row.revision, price: input.price, featureCodes: input.featureCodes, seatCap: input.seatCap },
    },
  })
  return row
}

/** The Plan Básico row for the SUPERADMIN screen (also when nothing was saved yet: `campaignId` null). */
export type BasicPlanRow = ListPriceRow & { featureCodes?: string[]; seatCap?: number | null; campaignName?: string }
export async function getBasicPlanRow(): Promise<BasicPlanRow> {
  const row = await rowOf(BASIC_PLAN_KEY)
  if (!row.campaignId) return row
  // Optional extras for the editor: read from the CURRENT publication (the draft may differ while a price is pending).
  const list = await prisma.hybridCampaign.findUnique({ where: { id: row.campaignId }, select: { currentPublicationId: true } })
  const publication = list?.currentPublicationId
    ? await prisma.hybridOfferPublication.findUnique({ where: { id: list.currentPublicationId }, select: { name: true, definition: true } })
    : null
  const definition = publication
    ? (hybridOfferDefinition.parse(publication.definition) as { featureCodes?: string[]; seatCap?: number | null })
    : null
  return {
    ...row,
    campaignName: publication?.name,
    ...(definition ? { featureCodes: definition.featureCodes ?? [], seatCap: definition.seatCap ?? null } : {}),
  }
}

/**
 * Finishes a pending price (preparation failed earlier); with nothing pending it returns the row unchanged.
 * `expectedRevision` is the row the admin saw: a newer save (a different pending) fails as superseded instead of being
 * published under their «Reintentar». Without it (clients before the field) it finishes whatever is pending.
 * A plan list WITH a pending price is refused (409 `PLAN_OFFER_OWNS_PLAN_LISTS`) once the plan offer has a version: that pending
 * may be the publisher's (a version still PREPARING), and finishing it here would put it on sale without moving both pointers.
 * With nothing pending there is nothing to finish: the row, with 200, exactly like before the plan offer (Codex B1 #4).
 */
export async function retryListPrice(productKey: string, staffId: string, expectedRevision?: number): Promise<ListPriceRow> {
  const list = await prisma.hybridCampaign.findFirst({
    where: { purpose: 'LIST', listProductKey: productKey },
    select: { id: true, revision: true, pendingPublicationId: true },
  })
  if (!list?.pendingPublicationId) return rowOf(productKey)
  await refusePlanListOnceOfferOwnsIt(productKey, 'retryListPrice')
  if (expectedRevision !== undefined && list.revision !== expectedRevision)
    throw new ConflictError('Hay un cambio de precio más reciente.', 'HYBRID_LIST_SUPERSEDED')
  return prepareAndFinalize(productKey as ProductKey, list.id, list.pendingPublicationId, list.revision, staffId)
}

// ---------------------------------------------------------------------------------------------------------------------
// The plan lists, written by the plan offer publisher (planes editables B1, design §15)
// ---------------------------------------------------------------------------------------------------------------------
//
// 🔴 Since the plan offer has a version these three are the ONLY writers of `PLAN:PRO` / `PLAN:PREMIUM`, so they never call
// `refusePlanListOnceOfferOwnsIt`: with it, the publisher would refuse itself after the v1. The old writers keep it.

// Planes libres (A5): each plan by its id, monthly (`PLAN:<id>`, today's for Pro and Premium) or yearly (`PLAN:<id>:YEARLY`).
// `interval` goes last and defaults to MONTHLY so the publisher's calls of today (Pro and Premium, monthly) stay as they are.

/** The plan list moved under the publisher (a lost CAS, or a ligada that is no longer on the list): reload and retry. */
function planListStale(key: ProductKey): never {
  throw new ConflictError(
    'La lista de precios del plan cambió mientras se publicaba la versión. Vuelve a cargar la oferta.',
    'PLAN_OFFER_STALE',
    { productKey: key },
  )
}

/** The product row of a plan's list: today's for Pro and Premium monthly; a plan by its id has none in «Precios». */
function productoDeLaListaDelPlan(planId: string, interval: IntervaloDelPlan): ProductRow {
  const productKey = llaveDeLaListaDelPlan(planId, interval)
  return (
    PRODUCTS.find(p => p.productKey === productKey) ?? {
      productKey,
      featureCode: null,
      planTier: null,
      name: planId,
      category: 'plan',
      minimumTier: null,
      notEditableReason: 'PLAN_PHASE_2',
    }
  )
}

/** Same price to the cent: both sides are pesos with at most two decimals. */
const sameCents = (a: number, b: number) => Math.round(a * 100) === Math.round(b * 100)

/**
 * What a version puts on a plan list: its price for the list's interval (pesos WITH IVA), its name and its lists (`reparto`, Task
 * 12c; a v2 version passes its `porPlan` too). `porId: true` (Planes libres, A6: an explicit discriminant) is the plan BY ITS ID (a
 * v2 version) and then `usuarios` is required (its seat cap, `null` = no cap); without it, the classic plan by its tier, as today
 * (only Pro and Premium, monthly).
 */
export type DatosDeLaListaDelPlan = { precio: number; nombre: string; reparto: FuncionesDeLaOferta } & (
  | { porId?: false; usuarios?: undefined }
  | { porId: true; usuarios: number | null }
)

/** The plan list's publication for these data: kind PLAN, same price forever, composition from the version's lists. */
function compilarListaDelPlan(planId: string, datos: DatosDeLaListaDelPlan, interval: IntervaloDelPlan) {
  // Nunca cae al formato clásico en silencio: un plan por su id sin `usuarios` es un error de quien llama.
  if (datos.porId && datos.usuarios === undefined) throw new Error(`La lista del plan ${planId} por su id necesita sus usuarios`)
  return compileHybridPublication(
    {
      schemaVersion: 1,
      kind: 'PLAN',
      ...(datos.porId ? { planId, usuarios: datos.usuarios } : { planTier: planId }),
      terms: {
        currency: 'MXN',
        interval,
        price: datos.precio,
        taxIncluded: true,
        promotionCycles: null,
        renewal: { kind: 'SAME_PRICE' },
      },
    },
    datos.reparto,
  )
}

/** The definition without its price: format (`planTier` or `planId`), `usuarios`, interval and the other frozen terms. */
const sinPrecio = (d: HybridOfferDefinition) => JSON.stringify({ ...d, terms: { ...d.terms, price: 0 } })

/**
 * The publication on sale already sells what the version brings: same name, same price and (Task 12c) the same composition, and
 * (Planes libres, A5) the same format, `usuarios`, interval and frozen terms. If not, publishing the version recompiles the list: a
 * NEW publication (a published one is immutable by trigger) with its own Stripe price; the old one stays for what was accepted with
 * it. The ONE rule both for `prepararListaDelPlan` and for what the preview announces (`diferenciaDeLaListaDelPlan`).
 */
function sirveLaEnVenta(
  current: { name: string; definition: Prisma.JsonValue; includedFeatureCodes: string[] },
  datos: DatosDeLaListaDelPlan,
  compiled: CompiledPublication,
): boolean {
  const codes = new Set(current.includedFeatureCodes)
  return (
    current.name === datos.nombre &&
    sameCents(priceOf(current.definition), datos.precio) &&
    sinPrecio(hybridOfferDefinition.parse(current.definition)) === sinPrecio(compiled.definition) &&
    codes.size === compiled.includedFeatureCodes.length &&
    compiled.includedFeatureCodes.every(code => codes.has(code))
  )
}

/**
 * The preview (Ruling 6): would publishing a version with these data create a new publication of the plan's list, and so a new
 * Stripe price (`seRecompila`)? Read-only, outside any transaction; the same rule as `prepararListaDelPlan` with nothing linked yet.
 * Task 13: also WHY in composition, the codes the compiled list adds (`entran`) and drops (`salen`) against the publication on sale
 * (with nothing on sale everything enters). Price and name are not here: the preview has them in `cambios`.
 */
export async function diferenciaDeLaListaDelPlan(
  planId: string,
  datos: DatosDeLaListaDelPlan,
  interval: IntervaloDelPlan = 'MONTHLY',
): Promise<{ seRecompila: boolean; entran: string[]; salen: string[] }> {
  const compiled = compilarListaDelPlan(planId, datos, interval)
  const list = await prisma.hybridCampaign.findFirst({
    where: { purpose: 'LIST', listProductKey: llaveDeLaListaDelPlan(planId, interval) },
    select: { currentPublicationId: true },
  })
  const current = list?.currentPublicationId
    ? await prisma.hybridOfferPublication.findUnique({
        where: { id: list.currentPublicationId },
        select: { name: true, definition: true, includedFeatureCodes: true },
      })
    : null
  if (!current) return { seRecompila: true, entran: [...compiled.includedFeatureCodes], salen: [] }
  return {
    seRecompila: !sirveLaEnVenta(current, datos, compiled),
    entran: compiled.includedFeatureCodes.filter(code => !current.includedFeatureCodes.includes(code)),
    salen: current.includedFeatureCodes.filter(code => !compiled.includedFeatureCodes.includes(code)).sort(),
  }
}

/**
 * Steps 1–3 of spec §4.2 for a plan list, on behalf of a pending version of the plan offer. Under the product lock it FIRST
 * asks the version which publication it already linked (`version.ligada`, which also refuses a version that is no longer the
 * pending one), so two overlapping retries end on the same publication:
 * - linked and on sale → `reusada: true`; linked and pending → `reusada: false` (its Stripe prices are prepared again);
 * - nothing linked: the publication on sale at the same price, name and composition (`sirveLaEnVenta`; the composition comes from
 *   the version's lists, Task 12c) → `reusada: true` (an old pending is released, and a
 *   name a discarded version left on the list goes back to the publication's);
 *   otherwise a new pending publication `kind: 'PLAN'` with that price and name (the list takes the name too).
 * Then `version.ligar` records it in the same transaction: if anything throws, nothing stays. Outside the transaction, when
 * `reusada` is false, `ensureHybridPublicationPrices` (idempotent by its lookup key); its failure is today's 409
 * `HYBRID_LIST_PREPARING`, and the pending publication stays linked for the retry. `precio` arrives in pesos WITH IVA.
 */
export async function prepararListaDelPlan(
  planId: string,
  datos: DatosDeLaListaDelPlan,
  staffId: string,
  version: {
    ligada: (tx: Prisma.TransactionClient) => Promise<string | null>
    ligar: (tx: Prisma.TransactionClient, r: { publicationId: string; reusada: boolean }) => Promise<void>
  },
  interval: IntervaloDelPlan = 'MONTHLY',
): Promise<{ publicationId: string; reusada: boolean }> {
  const product = productoDeLaListaDelPlan(planId, interval)
  const key = product.productKey as ProductKey
  const compiled = compilarListaDelPlan(planId, datos, interval)
  const result = await priceTransaction(async tx => {
    await lockProducts(tx, [key])
    const ligada = await version.ligada(tx)
    const list = await tx.hybridCampaign.findFirst({ where: { purpose: 'LIST', listProductKey: key } })
    let r: { publicationId: string; reusada: boolean }
    if (ligada) {
      if (list?.currentPublicationId === ligada) r = { publicationId: ligada, reusada: true }
      else if (list?.pendingPublicationId === ligada) r = { publicationId: ligada, reusada: false }
      else planListStale(key)
    } else {
      const current = list?.currentPublicationId
        ? await tx.hybridOfferPublication.findUnique({
            where: { id: list.currentPublicationId },
            select: { name: true, definition: true, includedFeatureCodes: true },
          })
        : null
      if (list?.currentPublicationId && current && sirveLaEnVenta(current, datos, compiled)) {
        // Una pendiente vieja se suelta, y el nombre que dejó una versión descartada (la reclamación renombra la lista) vuelve al de
        // la publicación en venta.
        const releasePending = list.pendingPublicationId !== null
        const restoreName = list.name !== current.name
        if (releasePending || restoreName) {
          const cleaned = await tx.hybridCampaign.updateMany({
            where: { id: list.id, revision: list.revision, pendingPublicationId: list.pendingPublicationId },
            data: {
              ...(releasePending ? { pendingPublicationId: null } : {}),
              ...(restoreName ? { name: current.name } : {}),
              revision: { increment: 1 },
            },
          })
          if (cleaned.count !== 1) planListStale(key)
        }
        r = { publicationId: list.currentPublicationId, reusada: true }
      } else {
        const pending = await createPendingIn(tx, product, compiled, list, staffId, datos.nombre, () => planListStale(key))
        r = { publicationId: pending.publicationId, reusada: false }
      }
    }
    await version.ligar(tx, r)
    return r
  })
  if (!result.reusada) await preparePublicationPrices(key, result.publicationId)
  return result
}

/**
 * Inside the publisher's movement (it holds the product locks): the plan list's pending publication goes on sale, revision
 * +1, the price rule against the new price and the `HYBRID_LIST_PRICE_SAVED` audit, as `finalizeListPublication` does. Already
 * on sale → nothing. Lost CAS → 409 `PLAN_OFFER_STALE` (the whole movement rolls back).
 */
export async function finalizarListaDelPlanEn(
  tx: Prisma.TransactionClient,
  planId: string,
  publicationId: string,
  staffId: string,
  interval: IntervaloDelPlan = 'MONTHLY',
): Promise<void> {
  const key = llaveDeLaListaDelPlan(planId, interval)
  const list = await tx.hybridCampaign.findFirst({ where: { purpose: 'LIST', listProductKey: key } })
  if (list?.currentPublicationId === publicationId) return
  if (!list || !(await putPendingOnSaleIn(tx, list, publicationId, list.revision))) planListStale(key)
  await afterPutOnSaleIn(tx, key, list, publicationId, staffId)
}

/** Discarding a version (caller holds the product locks): clears THAT pending publication of the plan list, nothing else. */
export async function soltarListaPendienteDelPlanEn(
  tx: Prisma.TransactionClient,
  planId: string,
  publicationId: string,
  interval: IntervaloDelPlan = 'MONTHLY',
): Promise<void> {
  await tx.hybridCampaign.updateMany({
    where: { purpose: 'LIST', listProductKey: llaveDeLaListaDelPlan(planId, interval), pendingPublicationId: publicationId },
    data: { pendingPublicationId: null, revision: { increment: 1 } },
  })
}

export type PlanSeedOutcome = 'CREATE' | 'EXISTS' | 'DIFFERENT_PRICE' | 'PENDING'

/** What seeding a plan list at `price` does to its row. A plan list that already has a price is never changed here. */
export function planSeedOutcome(row: Pick<ListPriceRow, 'price' | 'pendingPrice'>, price: number): PlanSeedOutcome {
  // A pending price is finished first, also over a list already on sale: republishing a composition can leave one.
  if (row.pendingPrice !== null) return 'PENDING'
  if (row.price !== null) return row.price === price ? 'EXISTS' : 'DIFFERENT_PRICE'
  return 'CREATE'
}

/**
 * Spec §4.2 «listas de los planes»: the LIST of a plan at the classic monthly price, through the same flow as
 * `saveListPrice` (product lock first, then a pending publication, Stripe, finalize) with a PLAN definition. Internal to
 * the seed script, never exposed over HTTP. Idempotent: a priced plan list is reported, never changed (phase 2 decides
 * plan prices); a price left pending by a failed Stripe preparation is finished. Refused (409 `PLAN_OFFER_OWNS_PLAN_LISTS`)
 * once the plan offer has a version: from then on only publishing a version writes the plan lists.
 */
export async function seedPlanList(
  tier: 'PRO' | 'PREMIUM',
  price: number,
  staffId: string,
): Promise<{ outcome: PlanSeedOutcome; row: ListPriceRow }> {
  await exigirSinVersionDeLaOferta('seedPlanList')
  const product = PRODUCTS.find(p => p.planTier === tier)!
  const before = await rowOf(product.productKey)
  const outcome = planSeedOutcome(before, price)
  if (outcome === 'EXISTS' || outcome === 'DIFFERENT_PRICE') return { outcome, row: before }
  if (outcome === 'PENDING') return { outcome, row: await retryListPrice(product.productKey, staffId) }
  const definition = {
    schemaVersion: 1,
    kind: 'PLAN',
    planTier: tier,
    terms: { currency: 'MXN', interval: 'MONTHLY', price, taxIncluded: true, promotionCycles: null, renewal: { kind: 'SAME_PRICE' } },
  }
  return { outcome, row: await saveList(product, definition, before.revision, staffId) }
}

/**
 * What the plan's list on sale lacks (`missing`) or still sells that the code dropped (`extra`). A publication freezes its
 * composition, so a function that enters the plan later (SERVICE_PAY, founder D3, 5-oct) never reaches the list by itself.
 * Empty both ways when there is no list on sale or a price is still pending (the seed finishes that one first).
 */
export async function planListCompositionGap(tier: 'PRO' | 'PREMIUM'): Promise<{ missing: string[]; extra: string[] }> {
  const list = await prisma.hybridCampaign.findFirst({
    where: { purpose: 'LIST', listProductKey: `PLAN:${tier}` },
    select: { currentPublicationId: true, pendingPublicationId: true },
  })
  if (!list?.currentPublicationId || list.pendingPublicationId) return { missing: [], extra: [] }
  const current = await prisma.hybridOfferPublication.findUniqueOrThrow({
    where: { id: list.currentPublicationId },
    select: { definition: true, includedFeatureCodes: true },
  })
  const { includedFeatureCodes } = compileHybridPublication(current.definition)
  return {
    missing: includedFeatureCodes.filter(code => !current.includedFeatureCodes.includes(code)),
    extra: current.includedFeatureCodes.filter(code => !includedFeatureCodes.includes(code)),
  }
}

/**
 * Republishes the plan's list with its SAME definition (price and terms) so its composition follows the code, through the
 * same flow as a saved price (product lock, pending publication, Stripe, finalize). Contracts already accepted keep theirs.
 * Does nothing when the list already sells the code's composition; a pending price must be finished first. Refused (409
 * `PLAN_OFFER_OWNS_PLAN_LISTS`) once the plan offer has a version.
 */
export async function recomposePlanList(
  tier: 'PRO' | 'PREMIUM',
  staffId: string,
): Promise<{ missing: string[]; extra: string[]; recomposed: boolean }> {
  await exigirSinVersionDeLaOferta('recomposePlanList')
  const product = PRODUCTS.find(p => p.planTier === tier)!
  const list = await prisma.hybridCampaign.findFirst({ where: { purpose: 'LIST', listProductKey: product.productKey } })
  if (!list?.currentPublicationId) throw new NotFoundError('Este plan no tiene precio de lista.', 'HYBRID_LIST_NOT_FOUND')
  if (list.pendingPublicationId) throw new ConflictError('Hay un precio pendiente de preparar: termínalo antes.', 'HYBRID_LIST_PREPARING')
  const gap = await planListCompositionGap(tier)
  if (!gap.missing.length && !gap.extra.length) return { ...gap, recomposed: false }
  const current = await prisma.hybridOfferPublication.findUniqueOrThrow({
    where: { id: list.currentPublicationId },
    select: { definition: true },
  })
  await saveList(product, current.definition, list.revision, staffId)
  // The price audit says before = after; this one says WHY the list was republished.
  const { currentPublicationId } = await prisma.hybridCampaign.findUniqueOrThrow({
    where: { id: list.id },
    select: { currentPublicationId: true },
  })
  await audit(prisma, list.id, staffId, 'HYBRID_LIST_RECOMPOSED', {
    productKey: product.productKey,
    missing: gap.missing,
    extra: gap.extra,
    publicationId: currentPublicationId,
  })
  return { ...gap, recomposed: true }
}

/** ACTIVE ↔ PAUSED. Pausing takes the function off loose sale; contracts already accepted keep their price. */
export async function setListPriceStatus(
  input: { productKey: string; status: 'ACTIVE' | 'PAUSED'; expectedRevision: number },
  staffId: string,
): Promise<ListPriceRow> {
  if (input.status !== 'ACTIVE' && input.status !== 'PAUSED') throw new BadRequestError('Estado no válido.', 'HYBRID_LIST_INVALID')
  // A plan list is read-only in phase 1: pausing it would take the self-service upgrade off sale.
  if (PRODUCTS.find(p => p.productKey === input.productKey)?.notEditableReason)
    throw new BadRequestError('Este producto no admite precio de lista en esta pantalla.', 'HYBRID_LIST_NOT_EDITABLE')
  const key = input.productKey as ProductKey
  await priceTransaction(async tx => {
    await lockProducts(tx, [key])
    const list = await tx.hybridCampaign.findFirst({ where: { purpose: 'LIST', listProductKey: key } })
    if (!list) throw new NotFoundError('Este producto no tiene precio de lista.', 'HYBRID_LIST_NOT_FOUND')
    if (list.revision !== input.expectedRevision) changed()
    if (list.status === input.status) return
    if (input.status === 'ACTIVE') {
      if (!list.currentPublicationId) throw new ConflictError('Guarda un precio antes de ponerlo en venta.', 'HYBRID_LIST_PRICE_REQUIRED')
      const current = await tx.hybridOfferPublication.findUniqueOrThrow({ where: { id: list.currentPublicationId } })
      await assertPriceRuleForList(tx, key, priceOf(current.definition))
    }
    const updated = await tx.hybridCampaign.updateMany({
      where: { id: list.id, purpose: 'LIST', revision: list.revision },
      data: { status: input.status, revision: { increment: 1 } },
    })
    if (updated.count !== 1) changed()
    await audit(tx, list.id, staffId, 'HYBRID_LIST_STATUS_CHANGED', { productKey: key, previous: list.status, status: input.status })
  })
  return rowOf(key)
}
