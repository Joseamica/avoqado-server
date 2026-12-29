import { z } from 'zod'
import { normalizeLegacyActivityActor } from '@/lib/activityAuditActor'
import type Stripe from 'stripe'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { BadRequestError, ConflictError, NotFoundError } from '@/errors/AppError'
import { FEATURE_CATALOG } from '@/config/featureCatalog'
import { PAID_PLAN_TIER_CODES, FREE_TIER_CODES } from '@/services/access/basePlan.service'
import {
  codigosDelPlan,
  elPlanTraeAlComprar,
  versionEn,
  type BaseTier,
  type PlanDelNegocio,
  type Repartos,
} from '@/services/access/repartoDePlanes'
import { repartosPublicados } from '@/services/access/repartosDeLaOferta'
import { inventarioDeObligaciones, type InventarioDeObligaciones } from '@/services/access/inventarioDeObligaciones'
import { evaluarCompatibilidad, sueltasQueElPlanAbsorbe, type ProyeccionDeCompra } from '@/services/access/obligacionesDeCobro'
import { getOrCreateStripeCustomer, stripe, STRIPE_DENTRO_DEL_CANDADO } from '@/services/stripe.service'
import { autorizarObligacionNueva } from '@/services/access/autorizarObligacionNueva'
import { fromStripeAmount } from '@/services/payments/providers/money'
import { hybridOfferDefinition } from './hybridOffer.schema'
import { assertCartDependencyTerms, lasQueDaLaGracia, ORIGEN_DE_LA_CONCESION, projectionCodes, retainedCoverage } from './hybridCoverage'
import { buildHybridQuote, esLineaDePlan, loQueTraeLaLinea, sueltaYaIncluida, type QuoteLine } from './hybridQuote'
import { exigirQueNingunPrepagoLaTraiga } from '@/services/planesLibres/contratoLocal.service'
import { hybridHash } from './hybridProvider'
import { STRIPE_MIN_CHARGE_CENTS_MXN } from './launchOfferMath'
import { readHybridCreditSource } from './hybridSources'
import { assertHybridBalanceUsable } from './hybridFundingGraph'
import { audienceIncludes, hybridOfferBlocker, type HybridOfferBlocker } from './hybridOfferEligibility'
import { lockProducts, productKeyOf, promotionWindow } from './hybridProduct'
import { assertKeepSelection } from '@/services/dashboard/seatReconciliation.service'
import { BASIC_PLAN_DEFINITION_WHERE, isBasicPlanDefinition } from './basicPlanAccess'
import { exigirCompraNuevaPermitida } from '@/services/billing/cotizacionDeLaOferta'
import { tomarCandadoDeLaOferta } from '@/services/billing/planOffer'
import { PLANES_LIBRES_LISTOS } from '@/services/billing/planesLibresListos'
import {
  apunteCambio,
  derechoALaPublicacion,
  exigirQueSeCobreHoy,
  sinRevisar,
  tarjetaDeLosSiguientesCobros,
  type DerechoALaPublicacion,
} from '@/services/planesLibres/compraDePlan.service'

const errorMap: z.ZodErrorMap = () => ({ message: 'Valor requerido o formato no válido' })
const codes = z
  .array(z.string({ errorMap }).regex(/^[A-Z][A-Z0-9_]{0,63}$/, 'Función no válida'), { errorMap })
  .max(100, 'Máximo 100 funciones')
export const hybridQuoteBody = z
  .object(
    {
      lines: z
        .array(
          z
            .object(
              {
                publicationId: z.string({ errorMap }).cuid('Oferta no válida'),
                selectedFeatureCodes: codes.default([]),
              },
              { errorMap },
            )
            .strict('Campo no admitido'),
          { errorMap },
        )
        .min(1, 'Elige una oferta')
        .max(8, 'Máximo ocho ofertas'),
      replaceSubscriptionIds: z
        .array(z.string({ errorMap }).regex(/^sub_[A-Za-z0-9]+$/, 'Suscripción no válida'), { errorMap })
        .max(8, 'Máximo ocho suscripciones')
        .default([]),
      dropFeatureCodes: codes.default([]),
      // "Who stays" if this purchase leaves the venue on Free (spec §4.3), applied once its first invoice is paid.
      // Optional with NO default: a quote without it keeps the exact input, and therefore its hash.
      keepStaffVenueIds: z
        .array(z.string({ errorMap }).min(1, 'Usuario no válido'), { errorMap })
        .max(50, 'Máximo 50 usuarios')
        .optional()
        .describe('Si la compra deja al negocio en Gratis: quién conserva su acceso (máximo 2, incluido el dueño)'),
    },
    { errorMap },
  )
  .strict('Campo no admitido')

export function assertHybridSalesOpen() {
  if (process.env.HYBRID_BILLING_ENABLED !== 'true')
    throw new ConflictError('Las nuevas ofertas aún no están disponibles para contratar.', 'HYBRID_SALES_CLOSED')
}

/** Las funciones de los renglones sueltos (no de plan) del carrito. */
const codigosSueltos = (lines: readonly QuoteLine[]) => lines.filter(line => !esLineaDePlan(line)).flatMap(line => line.featureCodes)

/**
 * The purchase as obligations. A plan line sells its frozen composition AND what the vigente of its plan brings (rule 6, Task 12):
 * a loose function that keeps charging and that the incoming plan brings by the vigente is a double charge (`evaluarCompatibilidad`).
 * 🔴 Codex código r1 #1: la línea de un plan por su id (v2, `planTier: null`) también es PLAN; como PAQUETE, un negocio que ya paga
 * Pro abría un segundo cobro de plan. Con la v1 nunca hay `planId`: igual que antes.
 */
export function hybridProjections(lines: ReturnType<typeof buildHybridQuote>['lines'], r: Repartos): ProyeccionDeCompra[] {
  return lines.map((line): ProyeccionDeCompra => {
    if (line.planTier) return { tipo: 'PLAN', tier: line.planTier, featureCodes: loQueTraeLaLinea(line, r) }
    if (line.planId) return { tipo: 'PLAN', tier: null, planId: line.planId, featureCodes: loQueTraeLaLinea(line, r) }
    return { tipo: 'PAQUETE', featureCodes: line.featureCodes }
  })
}

const accessUnverified = () => new ConflictError('No pudimos revisar todos los accesos del negocio.', 'HYBRID_ACCESS_UNVERIFIED')
const isPlanRow = (row: { feature: { code: string } }) => (PAID_PLAN_TIER_CODES as readonly string[]).includes(row.feature.code)

/**
 * Everything the venue keeps besides what it replaces: read for the quote and AGAIN under the purchase lock, where the
 * dated dependency check is repeated (spec §4.2 rule 5) — a contract's `cancelAt` is not part of the inventory hash.
 */
async function readRetained(
  db: Prisma.TransactionClient,
  venueId: string,
  inventory: InventarioDeObligaciones,
  replaceSubscriptionIds: string[],
  now: Date,
) {
  const keptIds = inventory.vivas.map(source => source.subscriptionId).filter(id => !replaceSubscriptionIds.includes(id))
  const [legacy, replacedContracts, contracts] = await Promise.all([
    db.venueFeature.findMany({
      where: {
        venueId,
        active: true,
        suspendedAt: null,
        AND: [
          { OR: [{ endDate: null }, { endDate: { gte: now } }] },
          { OR: [{ stripeSubscriptionId: null }, { stripeSubscriptionId: { notIn: replaceSubscriptionIds } }] },
        ],
      },
      select: { stripeSubscriptionId: true, endDate: true, planOfferVersionNumber: true, feature: { select: { code: true } } },
      orderBy: { id: 'asc' },
      take: 201,
    }),
    db.hybridContract.findMany({
      where: { venueId, stripeSubscriptionId: { in: replaceSubscriptionIds } },
      select: { id: true, stripeSubscriptionId: true },
      take: 65,
      orderBy: { id: 'asc' },
    }),
    db.hybridContract.findMany({
      where: { venueId, endedAt: null, stripeSubscriptionId: { in: keptIds } },
      select: {
        id: true,
        stripeSubscriptionId: true,
        featureCodes: true,
        startsAt: true,
        cancelAt: true,
        planTier: true,
        createdAt: true,
        publication: { select: { definition: true } },
      },
      take: 65,
      orderBy: { id: 'asc' },
    }),
  ])
  if (legacy.length > 200 || replacedContracts.length > 64 || contracts.length > 64) throw accessUnverified()
  const grants = await db.capabilityGrant.findMany({
    where: {
      venueId,
      OR: [{ contractId: null }, { contractId: { notIn: replacedContracts.map(c => c.id) } }],
      revokedAt: null,
      startsAt: { lte: now },
      endsAt: { gt: now },
    },
    select: { featureCode: true, endsAt: true, contractId: true, ...ORIGEN_DE_LA_CONCESION },
    take: 1001,
    orderBy: { id: 'asc' },
  })
  if (grants.length > 1000) throw accessUnverified()
  const deLaGracia = await lasQueDaLaGracia(db, venueId, grants, now)
  return { legacy, replacedContracts, contracts, grants: grants.filter(grant => !deLaGracia.has(grant)) }
}

/**
 * 🔴 Lo que el negocio YA tiene sin lo que la compra reemplaza (Task 12; `HYBRID_REPLACE`, Codex r4 N1): las suscripciones que se
 * quedan (un plan clásico, con lo que da con SU entrada), las filas sueltas, las concesiones y lo que le da su plan por la regla
 * (`elPlanIncluye`): la vigente de Gratis, las filas de plan que se quedan (las pagadas, con su entrada) y los contratos de plan que
 * se quedan con concesión vigente (regla 6). Sólo frena renglones SUELTOS (`sueltaYaIncluida`).
 */
function loQueYaTiene(
  inventory: InventarioDeObligaciones,
  replaceSubscriptionIds: readonly string[],
  retained: Awaited<ReturnType<typeof readRetained>>,
  r: Repartos,
): string[] {
  const tierDeFila = (code: string): BaseTier => (code === 'PLAN_PREMIUM' ? 'PREMIUM' : 'PRO')
  const filasDePlan = retained.legacy.filter(isPlanRow)
  const conConcesion = new Set(retained.grants.flatMap(grant => grant.contractId ?? []))
  const contratos = retained.contracts.flatMap(contract =>
    (contract.planTier === 'PRO' || contract.planTier === 'PREMIUM') && conConcesion.has(contract.id)
      ? [{ tier: contract.planTier as BaseTier, entrada: versionEn(r, contract.createdAt) }]
      : [],
  )
  const plan: PlanDelNegocio = {
    legacy: filasDePlan.map(row => tierDeFila(row.feature.code)),
    campana: contratos.map(c => c.tier),
    pagadas: [
      ...filasDePlan.flatMap(row =>
        row.stripeSubscriptionId ? [{ tier: tierDeFila(row.feature.code), entrada: row.planOfferVersionNumber ?? 1 }] : [],
      ),
      ...contratos,
    ],
  }
  return [
    ...new Set([
      ...inventory.vivas
        .filter(source => !replaceSubscriptionIds.includes(source.subscriptionId))
        .flatMap(source => source.proyecciones.flatMap(projectionCodes)),
      ...retained.legacy.filter(row => !isPlanRow(row)).map(row => row.feature.code),
      ...retained.grants.map(grant => grant.featureCode),
      ...codigosDelPlan(plan, r),
    ]),
  ]
}

/**
 * Spec §4.5 (option A): a function of a new line that the venue paid in a REPLACED contract moves to today's offer. The
 * quote says so: `from` is what that contract charged in its last paid period, `to` the line's price; equal is no change.
 * Only one function against itself: a plan or bundle price is never a function's rate (a function that came inside a
 * plan never had a standalone one), so both the paid line and the new line must cover exactly that one function.
 */
async function repricedFunctions(venueId: string, subscriptionIds: string[], lines: QuoteLine[]) {
  const periods = await Promise.all(
    subscriptionIds.map(stripeSubscriptionId =>
      prisma.hybridPaymentPeriod.findFirst({
        where: { venueId, stripeSubscriptionId },
        orderBy: [{ endsAt: 'desc' }, { id: 'desc' }],
        select: { composition: true },
      }),
    ),
  )
  const paid = new Map<string, Prisma.Decimal>()
  for (const period of periods)
    for (const line of Array.isArray(period?.composition) ? (period.composition as Array<{ featureCodes: string[]; amount: string }>) : [])
      if (line.featureCodes.length === 1) paid.set(line.featureCodes[0], new Prisma.Decimal(line.amount))
  return lines.flatMap(line => {
    if (line.featureCodes.length !== 1) return []
    const [featureCode] = line.featureCodes
    const from = paid.get(featureCode)
    const to = new Prisma.Decimal(line.terms.price)
    return from && !from.eq(to) ? [{ featureCode, from: from.toFixed(2), to: to.toFixed(2) }] : []
  })
}

function assertAudience(
  campaign: { audience: string; startsAt: Date; eligibleOrganizationIds: string[] },
  organization: { id: string; createdAt: Date },
) {
  if (!audienceIncludes(campaign, organization))
    throw new ConflictError('Esta oferta no está disponible para tu negocio.', 'HYBRID_OFFER_INELIGIBLE')
}

const OFFER_BLOCKED: Record<HybridOfferBlocker, () => ConflictError> = {
  UNAVAILABLE: () => new ConflictError('La oferta cambió o terminó. Revisa las condiciones vigentes.', 'HYBRID_OFFER_UNAVAILABLE'),
  FULL: () => new ConflictError('Se agotaron los lugares de la oferta.', 'HYBRID_OFFER_FULL'),
  INELIGIBLE: () => new ConflictError('Esta oferta no está disponible para tu negocio.', 'HYBRID_OFFER_INELIGIBLE'),
  PREPARING: () => new ConflictError('La oferta todavía está preparando su cobro.', 'HYBRID_OFFER_UNAVAILABLE'),
}
const offerChanged = () => new ConflictError('La oferta cambió; revisa una cotización nueva.', 'HYBRID_OFFER_UNAVAILABLE')

const idOf = (value: string | { id: string } | null | undefined) => (typeof value === 'string' ? value : (value?.id ?? null))

/**
 * The card a Plan Básico purchase charges with one click (Codex r5 #1): the customer's default; failing that, the
 * `default_payment_method` of its most recent PLAN subscription (also a trial that already ended); failing that, none —
 * and the purchase keeps today's hosted «Pagar». A card no longer attached to this customer is none: charging it would
 * fail at Stripe after the attempt was journaled.
 */
async function resolveBasicCard(customerId: string, known?: Stripe.Customer | Stripe.DeletedCustomer | null) {
  const customer = known ?? (await stripe.customers.retrieve(customerId, {}, STRIPE_DENTRO_DEL_CANDADO))
  if (customer.deleted) return null
  let paymentMethodId = idOf(customer.invoice_settings?.default_payment_method)
  if (!paymentMethodId) {
    // Newest first; one page. ponytail: a customer with >100 subscriptions and no plan among them falls back to «Pagar».
    const page = await stripe.subscriptions.list({ customer: customerId, status: 'all', limit: 100 }, STRIPE_DENTRO_DEL_CANDADO)
    const plan = page.data.find(sub => (PAID_PLAN_TIER_CODES as readonly string[]).includes(sub.metadata?.featureCode ?? ''))
    paymentMethodId = idOf(plan?.default_payment_method)
  }
  if (!paymentMethodId) return null
  const method = await stripe.paymentMethods.retrieve(paymentMethodId, {}, STRIPE_DENTRO_DEL_CANDADO)
  if (method.type !== 'card' || idOf(method.customer) !== customerId) return null
  return { id: method.id, last4: method.card?.last4 ?? null, brand: method.card?.brand ?? null }
}

/** Last digits of the card a stored Básico quote froze (never stored itself), for the confirmation preview; null if unreadable. */
export async function getQuotedPaymentCard(paymentMethodId: string) {
  const method = await stripe.paymentMethods.retrieve(paymentMethodId, {}, STRIPE_DENTRO_DEL_CANDADO).catch(() => null)
  return method?.type === 'card' ? { last4: method.card?.last4 ?? null, brand: method.card?.brand ?? null } : null
}

export async function resolveBasicPaymentMethod(customerId: string): Promise<string | null> {
  return (await resolveBasicCard(customerId))?.id ?? null
}

const PLAN_NAMES = { PRO: 'Pro', PREMIUM: 'Premium' } as const

/**
 * The Básico is bought from Free (Codex r4 #3, #6): never while a Pro/Premium lives (trial or paid, replacing it or not),
 * and never twice in a venue, whatever the publications. Repeated at acceptance by the same re-observation AND under the
 * purchase lock (final review #2), where a plan granted or a Básico delivered in between shows up.
 */
async function assertBasicPurchasable(
  db: Prisma.TransactionClient,
  venueId: string,
  timezone: string,
  inventory: InventarioDeObligaciones,
  legacyPlanRows: Array<{ stripeSubscriptionId: string | null; endDate: Date | null; feature: { code: string } }>,
) {
  const plans = [
    ...inventory.vivas.flatMap(source =>
      source.proyecciones.flatMap(p =>
        p.tipo === 'PLAN' && (p.tier === 'PRO' || p.tier === 'PREMIUM')
          ? [{ tier: p.tier, endsAt: inventory.detalle[source.subscriptionId]?.terminaEn ?? null }]
          : [],
      ),
    ),
    // A plan granted without a subscription (superadmin trial) is alive too.
    ...legacyPlanRows
      .filter(row => !row.stripeSubscriptionId)
      .map(row => ({
        tier: row.feature.code === 'PLAN_PREMIUM' ? ('PREMIUM' as const) : ('PRO' as const),
        endsAt: row.endDate?.toISOString() ?? null,
      })),
  ]
  if (plans.length) {
    const [plan] = plans
    const until = plan.endsAt
      ? ` hasta el ${new Intl.DateTimeFormat('es-MX', { dateStyle: 'long', timeZone: timezone }).format(new Date(plan.endsAt))}. Ese día podrás contratar el Básico.`
      : '. Cuando termine podrás contratar el Básico.'
    throw new ConflictError(`Tu ${PLAN_NAMES[plan.tier]} sigue activo${until}`, 'HYBRID_BASIC_PLAN_ALIVE')
  }
  const live = await db.hybridContract.findFirst({
    where: { venueId, endedAt: null, publication: { definition: BASIC_PLAN_DEFINITION_WHERE } },
    select: { id: true },
  })
  if (live) throw new ConflictError('Ya tienes el Básico', 'HYBRID_BASIC_ALREADY')
}

/**
 * Planes libres E2: lo que la compra de un plan v2 trae además del carrito; nunca entra al `input` (la aceptación lo vuelve a leer con
 * el esquema estricto de hoy). Sin nada, la compra de hoy.
 */
export interface ContextoDeLaCompra {
  /** El apunte de cobro al vencer (E5, E8): la compra ya la aceptó la dueña; no exige el interruptor ni la vigente (R8, R36). */
  cobroAlVencerId?: string | null
  /** La tarjeta guardada del apunte, que la entrega cobra sin la dueña. */
  paymentMethodId?: string | null
  /** La liga de un plan OCULTO (§3.6): entra a la cotización y se vuelve a revisar al aceptar. */
  ligaToken?: string | null
  /**
   * E9 (E2 menor #2): al cotizar un plan por su id, las sueltas vivas que ese plan trae se suman a `replaceSubscriptionIds`, como si la
   * dueña las eligiera en «Qué reemplazas». Sólo cotizando: entran al `input`, así que la aceptación las re-observa sin la opción.
   */
  reemplazarSueltasQueTrae?: boolean
}

/**
 * Planes libres E2 (R19, R26, R34): con qué derecho se compra cada línea de un plan por su id (la titular de su contrato o el apunte de
 * cobro: la publicación EXACTA, aunque su lista ya apunte a otra). Una línea clásica no lee nada. Con `db` = la tx del candado.
 */
async function derechosDelCarrito(
  db: Prisma.TransactionClient | typeof prisma,
  venueId: string,
  publications: { id: string; definition: Prisma.JsonValue }[],
  cobroAlVencerId: string | null,
  ahora: Date,
): Promise<{ derechos: Map<string, Exclude<DerechoALaPublicacion, null>>; versiones: Map<string, number> }> {
  const derechos = new Map<string, Exclude<DerechoALaPublicacion, null>>()
  /** Ola r3 #1: la versión del contrato de la titular, por publicación. */
  const versiones = new Map<string, number>()
  for (const publication of publications) {
    const definition = hybridOfferDefinition.parse(publication.definition)
    if (definition.kind !== 'PLAN' || !definition.planId) continue
    const { derecho, version } = await derechoALaPublicacion(db, {
      venueId,
      publicationId: publication.id,
      planId: definition.planId,
      cobroAlVencerId,
      ahora,
    })
    if (derecho) derechos.set(publication.id, derecho)
    if (version !== null) versiones.set(publication.id, version)
  }
  // El apunte compra UNA línea: la suya.
  if (cobroAlVencerId && (publications.length !== 1 || derechos.get(publications[0].id) !== 'APUNTE')) throw apunteCambio()
  return { derechos, versiones }
}

/**
 * Planes libres E3: un plan por su id va solo en su compra, como el Básico. Ya trae sus funciones, y con otra línea una cancelación de
 * Stripe terminaría el plan sin su gracia (la regla de la entrega exige que TODOS los contratos de la compra sean del plan).
 */
export const planSeCompraSolo = () =>
  new BadRequestError('Un plan ya trae sus funciones y se compra solo. Las funciones sueltas se compran aparte.', 'PLAN_SE_COMPRA_SOLO')
const esPlanPorSuId = (definition: unknown) => {
  const d = definition as { kind?: unknown; planId?: unknown } | null
  return d?.kind === 'PLAN' && typeof d.planId === 'string'
}

/** Re-read at acceptance with the same effective timestamp; changes require a new human-reviewed quote. */
export async function observeHybridQuote(
  venueId: string,
  pedido: z.output<typeof hybridQuoteBody>,
  effectiveAt: number,
  contexto: ContextoDeLaCompra = {},
) {
  let body = pedido
  const now = new Date()
  // Task 12: lo que se vende es la vigente, leída estricta y sin caché ANTES de leer Stripe (dañada → 503 `PLAN_NOT_CONFIGURED`,
  // también para un carrito de una sola función suelta).
  const repartos = await repartosPublicados({ sinCache: true, estricto: true })
  const venue = await prisma.venue.findUnique({ where: { id: venueId }, include: { organization: true } })
  if (!venue) throw new NotFoundError('Negocio no encontrado.')
  const publications = await prisma.hybridOfferPublication.findMany({
    where: { id: { in: body.lines.map(line => line.publicationId) } },
    take: 8,
    orderBy: { id: 'asc' },
    include: { campaign: true },
  })
  if (publications.length !== body.lines.length || new Set(publications.map(p => p.campaignId)).size !== publications.length)
    throw new BadRequestError('La selección contiene una oferta desconocida o repetida.')
  // Final review #2: combined with any other line, the Básico would skip its own rules (and cancel a live Pro).
  if (publications.length > 1 && publications.some(p => isBasicPlanDefinition(p.definition)))
    throw new BadRequestError('El Básico se contrata solo')
  if (publications.length > 1 && publications.some(p => esPlanPorSuId(p.definition))) throw planSeCompraSolo()
  const { derechos, versiones } = await derechosDelCarrito(prisma, venueId, publications, contexto.cobroAlVencerId ?? null, now)
  const parentListKeys: string[] = []
  for (const publication of publications) {
    const definition = hybridOfferDefinition.parse(publication.definition)
    const blocker = hybridOfferBlocker(
      {
        ...publication.campaign,
        // Con derecho, su publicación aunque la lista ya apunte a otra (lo demás de la lista se revisa igual).
        latestPublicationId: derechos.has(publication.id) ? publication.id : (publication.campaign.currentPublicationId ?? undefined),
      },
      { ...publication, renewalKind: definition.terms.renewal.kind },
      venue.organization,
      now,
    )
    if (blocker) throw OFFER_BLOCKED[blocker]()
    if (publication.campaign.promotionGroupId) {
      const key = productKeyOf(definition)
      if (!key) throw OFFER_BLOCKED.UNAVAILABLE()
      parentListKeys.push(key)
    }
  }
  // A generated promotion sells only while the LIST of its product does, also through its own link (spec §4.2).
  if (
    parentListKeys.length &&
    (await prisma.hybridCampaign.count({ where: { purpose: 'LIST', status: 'ACTIVE', listProductKey: { in: parentListKeys } } })) !==
      new Set(parentListKeys).size
  )
    throw OFFER_BLOCKED.UNAVAILABLE()
  // Single use is a promotion rule: a LIST is bought again freely and never holds a redemption.
  const redeemed = await prisma.hybridRedemption.findMany({
    where: {
      organizationId: venue.organizationId,
      campaignId: { in: publications.filter(p => p.campaign.purpose !== 'LIST').map(p => p.campaignId) },
      status: { not: 'RELEASED' },
    },
    take: 8,
    orderBy: { id: 'asc' },
  })
  if (redeemed.length)
    throw new ConflictError('Tu negocio ya utilizó esta campaña o tiene una aceptación pendiente.', 'HYBRID_OFFER_REDEEMED')
  // Planes editables (B2, Task 10, §11 F, §11.2): con una versión del editor, un plan fuera de venta (sin una prueba vigente de ese
  // plan) y el Básico no se compran por aquí: 409 PLAN_NOT_ON_SALE, antes de leer Stripe. Sin ella no se lee más que el puntero, y
  // sólo para una línea de plan o el Básico.
  for (const publication of publications) {
    const definition = hybridOfferDefinition.parse(publication.definition)
    await exigirCompraNuevaPermitida(prisma, {
      venueId,
      tier: definition.kind === 'PLAN' ? (definition.planTier ?? null) : null,
      planId: definition.kind === 'PLAN' ? (definition.planId ?? null) : null,
      basico: isBasicPlanDefinition(publication.definition),
      derecho: derechos.get(publication.id) ?? null,
      ligaToken: contexto.ligaToken ?? null,
    })
    // E2 (R31, R34): con tarjeta, un plan v2 se cobra hoy, salvo que ese plan ya esté cubierto o un prepago lo cubra. El apunte ya
    // lo decidió (se cobra al vencer). Antes de leer Stripe.
    if (definition.kind === 'PLAN' && definition.planId && derechos.get(publication.id) !== 'APUNTE')
      await exigirQueSeCobreHoy(prisma, venueId, definition.planId, now, body.replaceSubscriptionIds)
  }
  // La versión con la que se cotizó, para TODO carrito (Task 12, Codex r5-1; antes sólo con una línea de plan, b2-r1 #11): entra al
  // hash, y la aceptación la compara con la vigente bajo el candado de la oferta. Sólo con una versión del editor (2 o más); sin ella
  // el quote conserva la forma de hoy y su hash. E2: la compra con derecho (la titular o el apunte) cobra la publicación de SU
  // contrato, no la vigente: no la cita, y la aceptación vuelve a leer su derecho bajo el candado en lugar de compararla.
  const soloConDerecho = publications.length === 1 && derechos.has(publications[0].id)
  const offerVersion = repartos.vigente >= 2 && !soloConDerecho ? repartos.vigente : null
  // Ola r3 #1 (Codex b1e r2): la titular que recompra sin apunte lleva la versión de SU contrato hasta su contrato nuevo, como el apunte
  // lleva la suya. Entra al hash (la aceptación la vuelve a leer bajo el candado); sin titular, el quote conserva su forma de hoy.
  const versionDeLaTitular = soloConDerecho ? versiones.get(publications[0].id) : undefined
  const inventory = await inventarioDeObligaciones(venueId, { limite: Date.now() + 45000, repartos })
  if (inventory.conCambiosProgramados.length)
    throw new ConflictError('Resuelve los cambios de suscripción pendientes antes de continuar.', 'CAMBIOS_PROGRAMADOS')
  if (contexto.reemplazarSueltasQueTrae && publications.length === 1 && esPlanPorSuId(publications[0].definition)) {
    const trae = new Set(publications[0].includedFeatureCodes)
    const absorbidas = sueltasQueElPlanAbsorbe(inventory.vivas, code => trae.has(code)).map(x => x.sub)
    const ids = [...new Set([...body.replaceSubscriptionIds, ...absorbidas])]
    if (ids.length > 8)
      throw new BadRequestError('Tienes demasiadas funciones sueltas que este plan ya trae. Escríbenos.', 'DEMASIADAS_SUELTAS')
    body = { ...body, replaceSubscriptionIds: ids }
  }
  const replaced = inventory.vivas.filter(source => body.replaceSubscriptionIds.includes(source.subscriptionId))
  if (replaced.length !== new Set(body.replaceSubscriptionIds).size)
    throw new BadRequestError('No encontramos una suscripción de origen en este negocio.')
  if (replaced.some(source => source.proyecciones.some(p => p.tipo === 'AJENO' || p.tipo === 'DESCONOCIDO')))
    throw new ConflictError('Una suscripción de origen requiere revisión.', 'OBLIGACION_DESCONOCIDA')
  const retained = await readRetained(prisma, venueId, inventory, body.replaceSubscriptionIds, now)
  // «A purchase whose only line is the Básico»: only then a frozen card and one-click charge.
  const basic = publications.length === 1 && isBasicPlanDefinition(publications[0].definition)
  if (basic) await assertBasicPurchasable(prisma, venueId, venue.timezone, inventory, retained.legacy.filter(isPlanRow))
  const composition = buildHybridQuote({
    lines: body.lines.map(line => {
      const pub = publications.find(p => p.id === line.publicationId)!
      return {
        publication: { ...pub, definition: hybridOfferDefinition.parse(pub.definition) },
        selectedFeatureCodes: line.selectedFeatureCodes,
      }
    }),
    retainedFeatureCodes: loQueYaTiene(inventory, body.replaceSubscriptionIds, retained, repartos),
    // What the replaced subscription gave BEFORE: its own entry (the inventory's `featureCodes`), never a «Pro» rebuilt by tier.
    existing: replaced.map(source => ({
      subscriptionId: source.subscriptionId,
      featureCodes: source.proyecciones.flatMap(projectionCodes),
    })),
    dropFeatureCodes: body.dropFeatureCodes,
    repartos,
  })
  // C1 (r14 #1, r19 #2): una suelta que un prepago ya pagado trae (aunque empiece después) no se vende. Sólo con la marca: sin ella
  // no hay prepagos y la cotización no gana ni una consulta. Sus concesiones no entran a lo que se conserva (r15 #1).
  if (venue.conContratosNuevos) await exigirQueNingunPrepagoLaTraiga(prisma, venueId, codigosSueltos(composition.lines), now)
  assertCartDependencyTerms(
    retainedCoverage({ inventory, replaceSubscriptionIds: body.replaceSubscriptionIds, ...retained, repartos }),
    composition.lines,
    now,
  )
  const compatible = evaluarCompatibilidad(
    inventory.vivas,
    { tipo: 'HYBRID', proyecciones: hybridProjections(composition.lines, repartos), reemplaza: composition.replaces },
    (tier, code) => elPlanTraeAlComprar(tier, code, repartos),
  )
  if (!compatible.ok)
    throw new ConflictError(
      // B4 P6: quien compra un plan por su id no elige qué reemplaza; lo arreglamos con ella.
      publications.some(p => esPlanPorSuId(p.definition))
        ? 'Tu negocio ya tiene un cobro automático que choca con este plan. Escríbenos y hacemos el cambio contigo; no se cobró nada.'
        : 'La compra se superpone con una obligación vigente. Revisa qué suscripciones reemplazarás.',
      compatible.codigo,
    )
  const sources: Awaited<ReturnType<typeof readHybridCreditSource>>[] = []
  // Provider fan-out is bounded to the eight explicitly selected source subscriptions.
  for (const source of replaced) {
    const customerId = inventory.detalle[source.subscriptionId]?.customerId
    if (!customerId) throw new ConflictError('No pudimos verificar al titular del cobro de origen.')
    sources.push(await readHybridCreditSource(venueId, source.subscriptionId, customerId, effectiveAt))
  }
  const customer = venue.stripeCustomerId ? await stripe.customers.retrieve(venue.stripeCustomerId, {}, STRIPE_DENTRO_DEL_CANDADO) : null
  if (customer?.deleted) throw new ConflictError('El perfil de facturación necesita actualizarse.')
  const balance = customer && !customer.deleted ? customer.balance : 0
  if (customer && !customer.deleted) await assertHybridBalanceUsable(venueId, customer.id, balance)
  const card = basic && customer ? await resolveBasicCard(customer.id, customer) : null
  const paymentMethodId = contexto.paymentMethodId || card?.id
  const credit = sources.reduce((sum, source) => sum.add(source.amount), new Prisma.Decimal(0))
  const net = new Prisma.Decimal(composition.total).sub(credit).add(new Prisma.Decimal(balance).div(100))
  // B4 P6: Stripe no cobra menos de $10; da la factura por pagada y suma lo que faltó al siguiente cobro.
  const seSuma = net.gt(0) && net.lt(fromStripeAmount(STRIPE_MIN_CHARGE_CENTS_MXN))
  const repriced = await repricedFunctions(
    venueId,
    [...new Set(retained.replacedContracts.map(contract => contract.stripeSubscriptionId))],
    composition.lines,
  )
  const quote = {
    ...composition,
    // Hashed with the rest: acceptance re-derives it from the same rows. Omitted when empty, so a quote without a
    // repricing keeps the hash shape it had before this field existed.
    ...(repriced.length ? { repriced } : {}),
    ...(offerVersion !== null ? { offerVersion } : {}),
    ...(versionDeLaTitular !== undefined ? { versionDeLaTitular } : {}),
    input: body,
    // Codex r5 #2 / r6 #1: frozen here, hashed with the rest, read back by provisioning. Snapshot field, never `input`
    // (acceptance re-parses `input` with the strict public schema). Absent = today's hosted «Pagar». E2: the saved card of an
    // apunte (charged without the owner) goes the same way.
    ...(paymentMethodId ? { paymentMethodId } : {}),
    // E2 (§3.6): the link of a hidden plan, re-checked under the lock at acceptance. Snapshot field, absent without it.
    ...(contexto.ligaToken ? { ligaToken: contexto.ligaToken } : {}),
    effectiveAt,
    credit: credit.toFixed(2),
    dueNow: (seSuma ? new Prisma.Decimal(0) : Prisma.Decimal.max(0, net)).toFixed(2),
    ...(seSuma ? { seSumaAlSiguiente: net.toFixed(2) } : {}),
    creditBalanceAfter: Prisma.Decimal.max(0, net.negated()).toFixed(2),
    existingBalance: balance < 0 ? fromStripeAmount(-balance).negated().toFixed(2) : fromStripeAmount(balance).toFixed(2),
    sources,
    campaigns: publications.map(p => ({ id: p.campaignId, publicationId: p.id })),
    inventoryHash: hybridHash({
      vivas: [...inventory.vivas].sort((a, b) => a.subscriptionId.localeCompare(b.subscriptionId)),
      detalle: inventory.detalle,
    }),
  }
  return { quote, venue, publications, card, repartos, derechos, versiones, soloConDerecho }
}

/** Ola r7 (D): el tope de usuarios del plan v2 del carrito (null en su publicación = sin tope), o undefined si no lleva uno. */
export async function topeDelPlanV2(publicationIds: string[]): Promise<number | undefined> {
  const publications = await prisma.hybridOfferPublication.findMany({
    where: { id: { in: publicationIds } },
    select: { definition: true },
    take: 8,
  })
  for (const publication of publications) {
    const definition = hybridOfferDefinition.safeParse(publication.definition)
    if (definition.success && definition.data.kind === 'PLAN' && definition.data.planId) return definition.data.usuarios ?? Infinity
  }
  return undefined
}

/**
 * E2: `cobroAlVencerId` = la cotización del apunte de cobro (E5, E8), con su tarjeta guardada (`paymentMethodId`): no exige el
 * interruptor de ventas (R8, R36). `ligaToken`: la liga de un plan OCULTO (§3.6). Sin opciones, la de hoy.
 */
export async function createHybridQuote(
  venueId: string,
  staffId: string,
  input: unknown,
  opciones: { paymentMethodId?: string; cobroAlVencerId?: string; ligaToken?: string; reemplazarSueltasQueTrae?: boolean } = {},
) {
  if (opciones.paymentMethodId && !opciones.cobroAlVencerId)
    throw new Error('createHybridQuote: una tarjeta guardada sólo viaja con el apunte de cobro')
  if (!opciones.cobroAlVencerId) assertHybridSalesOpen()
  const parsed = hybridQuoteBody.safeParse(input)
  if (!parsed.success) throw new BadRequestError(parsed.error.issues.map(issue => issue.message).join('. '))
  if (parsed.data.keepStaffVenueIds?.length) {
    // Ola r7 (D, coherencia r5 #4): con un plan v2, contra SU tope (el `usuarios` de su publicación, el que aplica la entrega), como la
    // transferencia; si no, contra Gratis, como hoy. Apagado no lee nada más.
    const tope = PLANES_LIBRES_LISTOS ? await topeDelPlanV2(parsed.data.lines.map(line => line.publicationId)) : undefined
    await assertKeepSelection(venueId, parsed.data.keepStaffVenueIds, ...(tope === undefined ? [] : [tope]))
  }
  const observed = await observeHybridQuote(venueId, parsed.data, Math.floor(Date.now() / 1000), opciones)
  // A LIST never ends: only promotion lines can cap the review window below five minutes.
  const quoteExpiresAt = new Date(
    Math.min(Date.now() + 5 * 60000, ...observed.publications.flatMap(p => promotionWindow(p.campaign)?.endsAt.getTime() ?? [])),
  )
  const created = await prisma.hybridPurchase.create({
    data: {
      venueId,
      quotedById: staffId,
      quote: observed.quote as Prisma.InputJsonValue,
      quoteHash: hybridHash(observed.quote),
      quoteExpiresAt,
      status: 'QUOTED',
      // E2: el apunte que compra; `cobroSinLaDuena` se marca al aceptar (su índice único sólo cuenta compras aceptadas).
      ...(opciones.cobroAlVencerId ? { cobroAlVencerId: opciones.cobroAlVencerId } : {}),
    },
  })
  // The owner sees which card is charged before accepting; its ending is read now and never stored.
  const card = observed.card ?? (await tarjetaSiHoyNoPaga(venueId, observed.quote))
  return { ...created, paymentCard: card ? { last4: card.last4, brand: card.brand } : null }
}

/**
 * B4 P6: con $0 hoy no se abre la página de Stripe, y los siguientes cobros van a una tarjeta que ya tenemos, también si la había quitado: se
 * le dice antes cuál. Sólo en la respuesta: `paymentMethodId` en la cotización quiere decir «se cobra hoy a ésta».
 */
async function tarjetaSiHoyNoPaga(venueId: string, { dueNow, sources }: Pick<HybridQuoteSnapshot, 'dueNow' | 'sources'>) {
  return Number(dueNow) > 0 ? null : tarjetaDeLosSiguientesCobros(venueId, sources).catch(sinRevisar)
}

const acceptanceBody = z
  .object(
    {
      quoteHash: z.string({ errorMap }).regex(/^[a-f0-9]{64}$/, 'Cotización no válida'),
      clientKey: z
        .string({ errorMap })
        .min(8, 'La llave de intento está incompleta')
        .max(120, 'La llave de intento es demasiado larga')
        .regex(/^[A-Za-z0-9_-]+$/, 'Llave de intento no válida'),
    },
    { errorMap },
  )
  .strict('Campo no admitido')
export type HybridQuoteSnapshot = Awaited<ReturnType<typeof observeHybridQuote>>['quote']

/** Si la cotización todavía se puede aceptar, antes de volver a mirar Stripe. La corre también la vista previa del asistente (hz:3d4be3d8:D1). */
export async function juzgarCotizacion(
  venueId: string,
  quoteId: string,
  input: unknown,
  opciones: { cobroAlVencerId?: string; cobroSinLaDuena?: boolean } = {},
) {
  const parsed = acceptanceBody.safeParse(input)
  if (!parsed.success) throw new BadRequestError(parsed.error.issues.map(issue => issue.message).join('. '))
  const { quoteHash, clientKey } = parsed.data
  const purchase = await prisma.hybridPurchase.findUnique({ where: { id: quoteId, venueId } })
  if (!purchase) throw new NotFoundError('Cotización no encontrada.')
  if (quoteHash !== purchase.quoteHash) throw new ConflictError('La cotización no coincide con la que revisaste.', 'HYBRID_QUOTE_STALE')
  if (purchase.status !== 'QUOTED') {
    if (purchase.status === 'EXPIRED' || purchase.status === 'CANCELLED')
      throw new ConflictError('Este intento terminó. Solicita una cotización nueva.')
    return { purchase, quoteHash, clientKey, apunte: null }
  }
  const apunte = purchase.cobroAlVencerId ?? null
  if ((opciones.cobroAlVencerId ?? null) !== apunte) throw apunteCambio()
  if (opciones.cobroSinLaDuena && !apunte) throw new Error('acceptHybridQuote: el cobro sin la dueña sólo es de un apunte')
  if (!apunte) assertHybridSalesOpen()
  if (purchase.quoteExpiresAt <= new Date())
    throw new ConflictError('La cotización venció. Revisa una nueva antes de aceptar.', 'HYBRID_QUOTE_EXPIRED')
  const existingKey = await prisma.hybridPurchase.findUnique({ where: { venueId_clientKey: { venueId, clientKey } } })
  if (existingKey && existingKey.id !== quoteId) throw new ConflictError('Esta llave ya corresponde a otro intento.', 'HYBRID_KEY_REUSED')
  return { purchase, quoteHash, clientKey, apunte }
}

/**
 * Commits the reservation and accepted terms BEFORE any subscription can be created.
 *
 * E2 (E5, E8): with the apunte of the quote (`cobroAlVencerId`, which must match it), no sales switch; `cobroSinLaDuena` marks the
 * charge made without the owner (with `importeMaximoCents`, the most it may charge). `alAceptar` runs inside the acceptance
 * transaction, after its locks, its claim and its audit row: if it throws, nothing is accepted.
 */
export async function acceptHybridQuote(
  venueId: string,
  staffId: string,
  quoteId: string,
  input: unknown,
  opciones: {
    cobroAlVencerId?: string
    cobroSinLaDuena?: boolean
    importeMaximoCents?: number
    alAceptar?: (tx: Prisma.TransactionClient, purchase: Prisma.HybridPurchaseGetPayload<Record<string, never>>) => Promise<void>
  } = {},
) {
  const { purchase, quoteHash, clientKey, apunte } = await juzgarCotizacion(venueId, quoteId, input, opciones)
  if (purchase.status !== 'QUOTED') return purchase
  const saved = purchase.quote as unknown as HybridQuoteSnapshot
  if (saved.schemaVersion !== 1) throw new ConflictError('La cotización requiere una versión compatible.')
  const observed = await observeHybridQuote(venueId, hybridQuoteBody.parse(saved.input), saved.effectiveAt, {
    cobroAlVencerId: apunte,
    paymentMethodId: apunte ? saved.paymentMethodId : undefined,
    ligaToken: saved.ligaToken,
  })
  if (observed.quote.paymentMethodId !== saved.paymentMethodId)
    throw new ConflictError('Cambió tu tarjeta; revisa de nuevo', 'HYBRID_QUOTE_STALE')
  if (hybridHash(observed.quote) !== quoteHash)
    throw new ConflictError('Cambió tu acceso, saldo u oferta. Revisa una cotización nueva.', 'HYBRID_QUOTE_STALE')
  const customerId =
    observed.venue.stripeCustomerId ??
    (await getOrCreateStripeCustomer(venueId, observed.venue.organization.email, observed.venue.organization.name))
  return autorizarObligacionNueva(
    venueId,
    customerId,
    {
      tipo: 'HYBRID',
      proyecciones: hybridProjections(saved.lines, observed.repartos),
      reemplaza: saved.replaces,
    },
    async (tx, inventory, conContratosNuevos) => {
      // 🔴 Task 12 (Codex r3 #8, r4 B): ANTES de leer nada, el candado con el que se publica la oferta (después, los de producto:
      // mismo orden que el publicador). Una publicación no se cuela entre estas lecturas y el ACCEPTED. Para TODO carrito: la vigente
      // es la cotizada (la v1 o el respaldo cuentan como 1), leída DESPUÉS del candado con esta conexión, en una sola sentencia: lo que
      // el publicador confirmó antes ya se ve, y lo que viene espera a este candado.
      // ponytail: un solo candado para todas las aceptaciones y la publicación; el tramo es sólo base (ms). Por producto si estorba.
      await tomarCandadoDeLaOferta(tx)
      const repartos = await repartosPublicados({ estricto: true, db: tx })
      if (
        hybridHash({
          vivas: [...inventory.vivas].sort((a, b) => a.subscriptionId.localeCompare(b.subscriptionId)),
          detalle: inventory.detalle,
        }) !== saved.inventoryHash
      )
        throw new ConflictError('Cambió una suscripción antes de aceptar. Revisa la cotización.', 'HYBRID_QUOTE_STALE')
      const now = new Date()
      // Spec §4.2 rule 5: a cancellation scheduled after the re-observation above only shows up here, under the lock.
      // Reads only: no campaign row is written before lockProducts below.
      const retained = await readRetained(tx, venueId, inventory, saved.replaces, now)
      const basico = observed.publications.length === 1 && isBasicPlanDefinition(observed.publications[0].definition)
      if (basico) await assertBasicPurchasable(tx, venueId, observed.venue.timezone, inventory, retained.legacy.filter(isPlanRow))
      // C1 (r14 #1): lo mismo que al cotizar, bajo el candado de obligaciones (que también toma Confirmar un prepago); la marca es la
      // que la regla común leyó bajo ese candado.
      if (conContratosNuevos) await exigirQueNingunPrepagoLaTraiga(tx, venueId, codigosSueltos(saved.lines), now)
      // Ningún renglón suelto que el negocio ya tenga (leído bajo el candado, sin lo que se reemplaza) o que traiga el plan que entra.
      if (sueltaYaIncluida(saved.lines, loQueYaTiene(inventory, saved.replaces, retained, repartos), repartos))
        throw new ConflictError('Cambió tu acceso, saldo u oferta. Revisa una cotización nueva.', 'HYBRID_QUOTE_STALE')
      assertCartDependencyTerms(
        retainedCoverage({ inventory, replaceSubscriptionIds: saved.replaces, ...retained, repartos }),
        saved.lines,
        now,
      )
      // Invariant: every transaction that writes product-keyed campaign rows takes the sorted precio:<key> locks first, so
      // mirror carts and catalog operations (list price, promotion group) never wait on each other in opposite orders.
      await lockProducts(
        tx,
        observed.publications.flatMap(p => {
          if (p.campaign.purpose === 'LIST') return p.campaign.listProductKey ?? []
          return p.campaign.promotionGroupId ? (productKeyOf(hybridOfferDefinition.parse(p.definition)) ?? []) : []
        }),
      )
      // Planes editables (B2, Task 10): con la tx y bajo los candados, ANTES del claim, la misma revisión de venta. La versión ya se
      // comparó arriba, bajo el candado de la oferta (Task 12), para todo carrito: una cotización tomada con la v1 se niega desde la
      // primera publicación del editor aunque la v2 haya reusado la misma publicación híbrida (b2-r2 #9). Lo ya aceptado no pasa por aquí.
      // A7: una línea de plan por su id (v2) también: con una v2 vigente la decide `planDisponibleParaVender`.
      // E2: el derecho a la publicación exacta (la titular o el apunte) se vuelve a leer aquí, con la tx: si cambió, la oferta cambió.
      const { derechos, versiones } = await derechosDelCarrito(tx, venueId, observed.publications, apunte, now)
      // Ola r3 #1: también la versión de la titular (la que viaja hasta su contrato nuevo).
      if (
        observed.publications.some(
          p => derechos.get(p.id) !== observed.derechos.get(p.id) || versiones.get(p.id) !== observed.versiones.get(p.id),
        )
      )
        throw offerChanged()
      const lineaDePlan = saved.lines.find(line => line.planTier !== null || line.planId)
      const publicacionDelPlan = lineaDePlan && observed.publications.find(p => p.id === lineaDePlan.publicationId)
      await exigirCompraNuevaPermitida(tx, {
        venueId,
        tier: lineaDePlan?.planTier ?? null,
        planId: lineaDePlan?.planId ?? null,
        basico,
        derecho: publicacionDelPlan ? (derechos.get(publicacionDelPlan.id) ?? null) : null,
        ligaToken: saved.ligaToken ?? null,
      })
      if (lineaDePlan?.planId && publicacionDelPlan && derechos.get(publicacionDelPlan.id) !== 'APUNTE')
        await exigirQueSeCobreHoy(tx, venueId, lineaDePlan.planId, now, saved.replaces)
      // Task 12: TODO carrito, con la vigente leída bajo el candado de la oferta (arriba); un plan que salió de venta ya lo dijo arriba.
      // E2: la compra con derecho no citó la vigente (cobra la publicación de su contrato); su derecho ya se volvió a leer arriba.
      if (!observed.soloConDerecho && (saved.offerVersion ?? 1) !== repartos.vigente) throw offerChanged()
      const claimed = await tx.hybridPurchase.updateMany({
        where: { id: quoteId, venueId, status: 'QUOTED', quoteExpiresAt: { gt: now } },
        data: {
          status: 'ACCEPTED',
          acceptedAt: now,
          paymentExpiresAt: new Date(now.getTime() + 23 * 3600000),
          stripeCustomerId: customerId,
          clientKey,
          ...(opciones.cobroSinLaDuena ? { cobroSinLaDuena: true, importeMaximoCents: opciones.importeMaximoCents ?? null } : {}),
        },
      })
      if (claimed.count !== 1)
        throw new ConflictError('La cotización cambió o ya fue aceptada. Consulta el mismo intento.', 'HYBRID_QUOTE_STALE')
      for (const offer of [...observed.publications].sort((a, b) => a.campaignId.localeCompare(b.campaignId))) {
        const campaign = await tx.hybridCampaign.findUniqueOrThrow({ where: { id: offer.campaignId } })
        const window = promotionWindow(campaign)
        // E2: con derecho, la publicación de su contrato aunque la lista ya apunte a otra.
        const conDerecho = derechos.has(offer.id)
        if (
          campaign.status !== 'ACTIVE' ||
          campaign.startsAt > now ||
          (campaign.purpose !== 'LIST' && (!window || window.endsAt <= now)) ||
          (!conDerecho && campaign.currentPublicationId !== offer.id)
        )
          throw offerChanged()
        if (window && campaign.reservedCount + campaign.redeemedCount >= window.capacity)
          throw new ConflictError('La oferta ya no tiene lugares disponibles.', 'HYBRID_OFFER_FULL')
        assertAudience(campaign, observed.venue.organization)
        if (campaign.promotionGroupId) {
          // Its parent LIST must still be on sale; this write serializes the acceptance against pausing that list.
          const key = productKeyOf(hybridOfferDefinition.parse(offer.definition))
          const parent = key
            ? await tx.hybridCampaign.updateMany({
                where: { purpose: 'LIST', listProductKey: key, status: 'ACTIVE' },
                data: { updatedAt: now },
              })
            : { count: 0 }
          if (parent.count !== 1) throw offerChanged()
        }
        if (!window) {
          // A LIST: no redemption and no capacity. Same revision, still ACTIVE and still pointing at the quoted price is
          // what serializes this acceptance against a pause or a new price committed after the read above.
          const touched = await tx.hybridCampaign.updateMany({
            where: {
              id: campaign.id,
              revision: campaign.revision,
              status: 'ACTIVE',
              ...(conDerecho ? {} : { currentPublicationId: offer.id }),
            },
            data: { updatedAt: now },
          })
          if (touched.count !== 1) throw offerChanged()
          continue
        }
        const held = await tx.hybridCampaign.updateMany({
          where: {
            id: campaign.id,
            revision: campaign.revision,
            status: 'ACTIVE',
            reservedCount: campaign.reservedCount,
            redeemedCount: campaign.redeemedCount,
          },
          data: { reservedCount: { increment: 1 } },
        })
        if (held.count !== 1) throw offerChanged()
        const old = await tx.hybridRedemption.findUnique({
          where: { campaignId_organizationId: { campaignId: campaign.id, organizationId: observed.venue.organizationId } },
        })
        if (old && old.status !== 'RELEASED') throw new ConflictError('Tu negocio ya utilizó esta campaña.', 'HYBRID_OFFER_REDEEMED')
        if (old) await tx.hybridRedemption.update({ where: { id: old.id }, data: { purchaseId: quoteId, status: 'RESERVED' } })
        else
          await tx.hybridRedemption.create({
            data: { campaignId: campaign.id, organizationId: observed.venue.organizationId, purchaseId: quoteId },
          })
      }
      const credits = saved.sources.filter(source => new Prisma.Decimal(source.amount).gt(0))
      if (credits.length)
        await tx.hybridCreditAllocation.createMany({
          data: credits.map(source => ({
            purchaseId: quoteId,
            sourceInvoiceId: source.sourceInvoiceId,
            sourceSubscriptionId: source.sourceSubscriptionId,
            amount: new Prisma.Decimal(source.amount),
          })),
        })
      // E5: el cobro al vencer acepta como 'SYSTEM' si quien guardó la tarjeta ya no existe; la bitácora va sin persona. E6: un
      // MASTER_ADMIN queda en `data.unknownStaffId`.
      const actor = normalizeLegacyActivityActor(staffId, {
        quoteHash,
        dueNow: saved.dueNow,
        credit: saved.credit,
        publicationIds: saved.lines.map(line => line.publicationId),
      })
      await tx.activityLog.create({
        data: {
          staffId: actor.staffId,
          venueId,
          action: 'HYBRID_PURCHASE_ACCEPTED',
          entity: 'HybridPurchase',
          entityId: quoteId,
          data: actor.data,
        },
      })
      const aceptada = await tx.hybridPurchase.findUniqueOrThrow({ where: { id: quoteId, venueId } })
      if (opciones.alAceptar) await opciones.alAceptar(tx, aceptada)
      return aceptada
    },
  )
}

/** La liga de un plan oculto no viaja a quien sólo lee la compra (E2 menor #3): la aceptación la lee de la fila. */
function sinLiga(quote: Prisma.JsonValue): Prisma.JsonValue {
  if (!quote || typeof quote !== 'object' || Array.isArray(quote) || !('ligaToken' in quote)) return quote
  const { ligaToken: _liga, ...resto } = quote
  return resto
}

export function hybridPurchaseView(
  purchase: Prisma.HybridPurchaseGetPayload<Record<string, never>> & {
    paymentCard?: { last4: string | null; brand: string | null } | null
  },
) {
  return {
    // Sólo en la respuesta de la cotización: a qué tarjeta cobra el Básico de un clic o, con $0 hoy, a cuál irán los siguientes cobros de un plan.
    ...(purchase.paymentCard ? { paymentCard: purchase.paymentCard } : {}),
    id: purchase.id,
    status: purchase.status,
    quote: sinLiga(purchase.quote),
    quoteHash: purchase.quoteHash,
    quoteExpiresAt: purchase.quoteExpiresAt,
    acceptedAt: purchase.acceptedAt,
    paymentExpiresAt: purchase.paymentExpiresAt,
    lastIssue: purchase.lastIssue,
  }
}

export async function getHybridPurchaseStatus(venueId: string, purchaseId: string) {
  const purchase = await prisma.hybridPurchase.findUnique({ where: { id: purchaseId, venueId } })
  if (!purchase) throw new NotFoundError('Compra no encontrada.')
  // La ventana relee su cotización al pintarla y al recargar: sin esto, el renglón de la tarjeta se borraba al instante.
  const paymentCard =
    purchase.status === 'QUOTED' ? await tarjetaSiHoyNoPaga(venueId, purchase.quote as unknown as HybridQuoteSnapshot) : null
  return hybridPurchaseView({ ...purchase, paymentCard })
}

/** Cross-tab recovery works even if browser storage was cleared after acceptance. */
export async function getCurrentHybridPurchase(venueId: string) {
  const purchase = await prisma.hybridPurchase.findFirst({
    where: { venueId, status: { notIn: ['QUOTED', 'COMPLETED', 'CANCELLED', 'EXPIRED'] } },
    orderBy: [{ acceptedAt: 'desc' }, { id: 'desc' }],
  })
  return purchase ? hybridPurchaseView(purchase) : null
}

export async function assertHybridOnboardingPurchase(organizationId: string, purchaseId?: string, tx: Prisma.TransactionClient = prisma) {
  const pending = await tx.hybridPurchase.findFirst({
    where: { venue: { organizationId }, status: { notIn: ['QUOTED', 'COMPLETED', 'CANCELLED', 'EXPIRED'] } },
    select: { id: true },
  })
  if (pending)
    throw new ConflictError('Tienes una compra sin confirmar. Retoma el mismo intento antes de terminar.', 'HYBRID_ACTIVATION_PENDING')
  if (!purchaseId) return
  const purchase = await tx.hybridPurchase.findFirst({
    where: { id: purchaseId, status: 'COMPLETED', venue: { organizationId } },
    select: { id: true },
  })
  if (!purchase)
    throw new ConflictError('Tu compra aún no está activa. Retoma el mismo intento antes de terminar.', 'HYBRID_ACTIVATION_PENDING')
}

/** The inventory already enforces provider traversal ceilings; inability to observe is an explicit error. */
export async function getHybridReplacementOptions(venueId: string) {
  // Task 12: la lista de reemplazo es parte de comprar: la vigente, estricta y sin caché. Cada suscripción dice lo que da con SU
  // entrada; lo que se queda pase lo que pase (`standaloneFeatureCodes`) incluye lo que la vigente da en Gratis.
  const repartos = await repartosPublicados({ sinCache: true, estricto: true })
  const inventory = await inventarioDeObligaciones(venueId, { limite: Date.now() + 45000, repartos })
  const now = new Date()
  const [manual, grants] = await Promise.all([
    prisma.venueFeature.findMany({
      where: { venueId, stripeSubscriptionId: null, active: true, suspendedAt: null, OR: [{ endDate: null }, { endDate: { gt: now } }] },
      select: { feature: { select: { code: true } } },
      orderBy: { id: 'asc' },
      take: 201,
    }),
    prisma.capabilityGrant.findMany({
      where: {
        venueId,
        contractId: null,
        revokedAt: null,
        startsAt: { lte: now },
        endsAt: { gt: now },
        featureCode: { in: FEATURE_CATALOG.flatMap(row => (row.featureCode ? [row.featureCode] : [])) },
      },
      select: { featureCode: true, ...ORIGEN_DE_LA_CONCESION },
      orderBy: { id: 'asc' },
      take: 1001,
    }),
  ])
  if (manual.length > 200 || grants.length > 1000)
    throw new ConflictError('No pudimos revisar todos los accesos del negocio.', 'HYBRID_ACCESS_UNVERIFIED')
  const manualCodes = manual.flatMap(row => {
    const code = row.feature.code
    // Un plan sin Stripe (cortesía o prueba) da lo que la vigente de su plan trae.
    if (code === 'PLAN_PRO' || code === 'PLAN_PREMIUM')
      return codigosDelPlan({ legacy: [code === 'PLAN_PRO' ? 'PRO' : 'PREMIUM'], campana: [], pagadas: [] }, repartos)
    return [code]
  })
  const deGratis = codigosDelPlan({ legacy: [], campana: [], pagadas: [] }, repartos)
  const deLaGracia = await lasQueDaLaGracia(prisma, venueId, grants, now)
  const concedidas = grants.filter(row => !deLaGracia.has(row)).map(row => row.featureCode)
  return {
    standaloneFeatureCodes: [...new Set([...FREE_TIER_CODES, ...deGratis, ...manualCodes, ...concedidas])].sort(),
    total: inventory.vivas.length,
    items: inventory.vivas.map(source => ({
      subscriptionId: source.subscriptionId,
      featureCodes: [...new Set(source.proyecciones.flatMap(projectionCodes))],
      replaceable:
        !inventory.conCambiosProgramados.includes(source.subscriptionId) &&
        source.proyecciones.every(p => p.tipo !== 'AJENO' && p.tipo !== 'DESCONOCIDO'),
    })),
  }
}
