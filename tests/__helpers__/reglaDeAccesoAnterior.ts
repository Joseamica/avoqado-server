/**
 * 🔴 COPIA CONGELADA · NO SE EDITA.
 *
 * La regla de acceso al plan tal como estaba en `origin/develop` 56389e450, antes de la regla única (planes editables
 * fase 2, Task 3). Es la vara con la que se mide que la regla nueva contesta igual: si la regla de hoy cambia a propósito,
 * se revisa la prueba que la usa; esta copia no se «arregla».
 *
 * Sacada con `git show 56389e450:<ruta>` de:
 *   - src/services/access/basePlan.service.ts: las listas, `elPlanConcede`, `getVenueBaseTier` (las ocho salidas la llaman
 *     con `legacyOnly: true`), `venueIsExemptFromPlanGating`, `getVenueGrantedFeatureCodes`, el cálculo de
 *     `grantedFeatureCodes` de `getVenuePlanInfo`, `venueHasFeatureAccess`, `organizationHasFeatureAccess` y
 *     `venuesWithFeatureAccess`;
 *   - src/services/access/feature-metadata.service.ts: `getFeatureMetadataForVenue` (su `tierGrants`) y
 *     `resolveFeatureGateState`;
 *   - src/services/dashboard/venueFeature.dashboard.service.ts: `assertNoIncluidaEnElPlan` y `getVenueFeatureStatus` (su
 *     `tierGrants`);
 *   - src/services/launchCampaigns/hybridFeatureGrid.service.ts: `resolveFeatureAccess` y el `access` de
 *     `getHybridFeatureGrid`.
 *
 * Agregado en la ronda de arreglos (Codex b1 #4), con el mismo `git show 56389e450` y la misma regla (no se edita): de
 * basePlan.service.ts, `getContractBaseTier`, `getVenueBaseTier` en sus DOS modos y `getVenuePlanInfo` completo (sin la
 * opción `esperarTodasLasRamas`, que sólo cambia cómo espera, no qué contesta); de
 * src/middlewares/checkFeatureAccess.middleware.ts, `checkFeatureAccess` (el portero HTTP) sin logs. El portero no lo tocó
 * el bloque 1: se congela para que corra contra la regla de antes, no contra la nueva.
 *
 * Adaptada SÓLO para correr en una prueba: sin comentarios largos ni logs; el panel no consulta Stripe (se niega con un
 * negocio que tiene tarjeta guardada); la cuadrícula devuelve sólo `id` y `access`. Lo que el bloque 1 no tocó se importa:
 * prisma, la ventana de acceso, el resolutor de exentos, las concesiones comerciales, el catálogo y los errores.
 */
import prisma from '@/utils/prismaClient'
import { ConflictError, NotFoundError } from '@/errors/AppError'
import { FEATURE_CATALOG, RETIRADAS_DE_LA_VENTA, type FeatureCatalogEntry } from '@/config/featureCatalog'
import { daAcceso, ventanaDeAccesoWhere, type FilaConVentana } from '@/services/access/ventanaDeAcceso'
import { GRANDFATHER_SELECT, resolveGrandfathered } from '@/services/access/grandfather'
import { grantedCapabilityCodes, hasCapabilityGrant, venuesWithCapabilityGrant } from '@/services/access/capabilityGrants.service'
import type { Request, Response, NextFunction } from 'express'
import { requestIsSuperAdmin } from '@/middlewares/checkFeatureAccess.middleware'
import { resolveRequestVenueId } from '@/middlewares/checkPermission.middleware'

// ───────────────────────── basePlan.service.ts ─────────────────────────

export const PAID_PLAN_TIER_CODES = ['PLAN_PRO', 'PLAN_PREMIUM'] as const

export const PREMIUM_ONLY_CODES = [
  'CFDI',
  'INVENTORY_TRACKING',
  'COMMISSIONS',
  'ATTENDANCE_TRACKING',
  'SERIALIZED_INVENTORY',
  'AUTO_REORDER',
  'TRANSACTION_EXPORT',
  'MERCHANT_ROUTING_RULES',
  'DELIVERY_CHANNELS',
  'OFFLINE_LAN_HUB',
  'SCALE_INTEGRATION',
  'UPSELL_AI',
] as const

export const PREMIUM_ONLY_SIN_CATALOGO = ['SHOPIFY_INTEGRATION'] as const

export const CODIGOS_DE_PILOTO = ['MESAS_SIN_RED'] as const

export const FREE_TIER_CODES = ['CHATBOT'] as const

export type BaseTier = 'PREMIUM' | 'PRO'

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
  'PRICE_LABELS',
  'WHITE_LABEL_DASHBOARD',
  'MASTER_CATALOG',
  'KITCHEN_DISPLAY',
  'AGGREGATOR_PASSES',
  'SERVICE_PAY',
  'CUSTOMER_DISPLAY_PROMOS',
  'GIFT_CARDS',
  'PRODUCT_VARIANTS',
  'DEVICE_MENUS',
  ...PREMIUM_ONLY_CODES,
  ...PREMIUM_ONLY_SIN_CATALOGO,
])

export function elPlanConcede(tier: BaseTier, code: string): boolean {
  if ((PAID_PLAN_TIER_CODES as readonly string[]).includes(code)) return false
  if ((FREE_TIER_CODES as readonly string[]).includes(code)) return true
  if (!LEGACY_PLAN_CODES.has(code)) return false
  if (tier === 'PREMIUM') return true
  return !(PREMIUM_ONLY_CODES as readonly string[]).includes(code) && !(PREMIUM_ONLY_SIN_CATALOGO as readonly string[]).includes(code)
}

function isActiveWindow(vf: FilaConVentana, now: Date = new Date()): boolean {
  return daAcceso(vf, now)
}

const activeWindowWhere = ventanaDeAccesoWhere

/** `getVenueBaseTier(venueId, { legacyOnly: true })`: sin `getContractBaseTier`, que con `legacyOnly` vale null. */
async function getVenueBaseTierLegacy(venueId: string): Promise<BaseTier | null> {
  const rows = await prisma.venueFeature.findMany({
    where: { venueId, feature: { code: { in: [...PAID_PLAN_TIER_CODES] } } },
    select: { active: true, suspendedAt: true, endDate: true, gracePeriodEndsAt: true, feature: { select: { code: true } } },
  })
  const now = new Date()
  let hasPro = false
  for (const r of rows) {
    if (!isActiveWindow(r, now)) continue
    if (r.feature.code === 'PLAN_PREMIUM') return 'PREMIUM'
    if (r.feature.code === 'PLAN_PRO') hasPro = true
  }
  return hasPro ? 'PRO' : null
}

const DEMO_VENUE_STATUSES = ['LIVE_DEMO', 'TRIAL'] as const

async function venueIsExemptFromPlanGating(venueId: string): Promise<boolean> {
  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { ...GRANDFATHER_SELECT, status: true } })
  if (!venue) return false
  if (resolveGrandfathered(venue)) return true
  return (DEMO_VENUE_STATUSES as readonly string[]).includes(venue.status as string)
}

async function getVenueGrantedFeatureCodes(venueId: string): Promise<string[]> {
  const filas = await prisma.venueFeature.findMany({
    where: { venueId, ...activeWindowWhere(new Date()), feature: { code: { notIn: [...PAID_PLAN_TIER_CODES] } } },
    select: { feature: { select: { code: true } } },
    orderBy: { id: 'asc' },
    take: 201,
  })
  if (filas.length > 200) throw new ConflictError('No pudimos revisar todos los accesos del negocio.', 'HYBRID_ACCESS_UNVERIFIED')
  const commercial = await grantedCapabilityCodes(venueId)
  return [...new Set([...filas.map(f => f.feature.code), ...commercial])].sort()
}

/** El `grantedFeatureCodes` de `getVenuePlanInfo`. */
export async function grantedFeatureCodes(venueId: string): Promise<string[]> {
  const [individualCodes, legacyTier] = await Promise.all([getVenueGrantedFeatureCodes(venueId), getVenueBaseTierLegacy(venueId)])
  return [
    ...new Set([
      ...individualCodes,
      ...FREE_TIER_CODES,
      ...[...LEGACY_PLAN_CODES].filter(code => legacyTier && elPlanConcede(legacyTier, code)),
    ]),
  ].sort()
}

export async function venueHasFeatureAccess(venueId: string, featureCode: string): Promise<boolean> {
  if (await venueIsExemptFromPlanGating(venueId)) return true

  const vf = await prisma.venueFeature.findFirst({
    where: { venueId, feature: { code: featureCode } },
    select: { active: true, endDate: true, suspendedAt: true, gracePeriodEndsAt: true },
  })
  if (vf && isActiveWindow(vf)) return true
  if (await hasCapabilityGrant(venueId, featureCode)) return true

  if ((PAID_PLAN_TIER_CODES as readonly string[]).includes(featureCode)) return false

  if ((FREE_TIER_CODES as readonly string[]).includes(featureCode)) return true

  const tier = await getVenueBaseTierLegacy(venueId)
  return tier != null && elPlanConcede(tier, featureCode)
}

export async function organizationHasFeatureAccess(organizationId: string, featureCode: string): Promise<boolean> {
  const now = new Date()
  const codes = [featureCode]
  if (elPlanConcede('PRO', featureCode)) codes.push('PLAN_PRO')
  if (elPlanConcede('PREMIUM', featureCode)) codes.push('PLAN_PREMIUM')
  const venue = await prisma.venue.findFirst({
    where: {
      organizationId,
      ...((FREE_TIER_CODES as readonly string[]).includes(featureCode)
        ? {}
        : {
            OR: [
              { seatCapExempt: true },
              { organization: { seatCapExempt: true } },
              { status: { in: [...DEMO_VENUE_STATUSES] } },
              { features: { some: { feature: { code: { in: codes } }, ...activeWindowWhere(now) } } },
              { capabilityGrants: { some: { featureCode, revokedAt: null, startsAt: { lte: now }, endsAt: { gt: now } } } },
            ],
          }),
    },
    select: { id: true },
  })
  return venue !== null
}

export async function venuesWithFeatureAccess(venueIds: string[], featureCode: string): Promise<Set<string>> {
  if (venueIds.length === 0) return new Set()
  const now = new Date()
  const activeWindow = activeWindowWhere(now)

  const venuesForExemption = await prisma.venue.findMany({
    where: { id: { in: venueIds } },
    select: { id: true, ...GRANDFATHER_SELECT, status: true },
  })
  const entitled = new Set(
    venuesForExemption
      .filter(v => resolveGrandfathered(v) || (DEMO_VENUE_STATUSES as readonly string[]).includes(v.status as string))
      .map(v => v.id),
  )

  const withFeature = await prisma.venueFeature.findMany({
    where: { venueId: { in: venueIds }, feature: { code: featureCode }, ...activeWindow },
    select: { venueId: true },
  })
  for (const v of withFeature) entitled.add(v.venueId)
  for (const id of await venuesWithCapabilityGrant(venueIds, featureCode)) entitled.add(id)

  if ((PAID_PLAN_TIER_CODES as readonly string[]).includes(featureCode)) return entitled

  if ((FREE_TIER_CODES as readonly string[]).includes(featureCode)) return new Set(venueIds)

  if (!elPlanConcede('PREMIUM', featureCode)) return entitled

  const withPremium = await prisma.venueFeature.findMany({
    where: { venueId: { in: venueIds }, feature: { code: 'PLAN_PREMIUM' }, ...activeWindow },
    select: { venueId: true },
  })
  for (const v of withPremium) entitled.add(v.venueId)

  if (elPlanConcede('PRO', featureCode)) {
    const withPro = await prisma.venueFeature.findMany({
      where: { venueId: { in: venueIds }, feature: { code: 'PLAN_PRO' }, ...activeWindow },
      select: { venueId: true },
    })
    for (const v of withPro) entitled.add(v.venueId)
  }

  return entitled
}

// ───────────────────────── feature-metadata.service.ts ─────────────────────────

type FeatureGateState = 'ACTIVE' | 'TRIALING' | 'LOCKED' | 'TRIAL_EXPIRED' | 'SUSPENDED' | 'GRACE_PERIOD'

const ACCESS_GRANTING_STATES: ReadonlySet<FeatureGateState> = new Set<FeatureGateState>(['ACTIVE', 'TRIALING', 'GRACE_PERIOD'])

interface VenueFeatureSnapshot {
  active: boolean
  endDate: Date | null
  suspendedAt: Date | null
  gracePeriodEndsAt: Date | null
}

function resolveFeatureGateState(venueFeature: VenueFeatureSnapshot | null | undefined, now: Date = new Date()): FeatureGateState {
  if (!venueFeature) return 'LOCKED'
  if (venueFeature.suspendedAt) return 'SUSPENDED'
  if (daAcceso(venueFeature, now)) {
    if (venueFeature.gracePeriodEndsAt && venueFeature.gracePeriodEndsAt >= now) return 'GRACE_PERIOD'
    return venueFeature.endDate ? 'TRIALING' : 'ACTIVE'
  }
  if (!venueFeature.active) {
    return venueFeature.endDate && venueFeature.endDate <= now ? 'TRIAL_EXPIRED' : 'LOCKED'
  }
  if (venueFeature.gracePeriodEndsAt) return 'SUSPENDED'
  return 'TRIAL_EXPIRED'
}

export async function getFeatureMetadataForVenue(venueId: string) {
  const [features, venueFeatures, baseTier, isExempt, commercialCodes] = await Promise.all([
    prisma.feature.findMany({
      where: { active: true },
      select: { code: true, name: true, description: true, monthlyPrice: true, stripePriceId: true },
    }),
    prisma.venueFeature.findMany({
      where: { venueId },
      select: { active: true, endDate: true, suspendedAt: true, gracePeriodEndsAt: true, feature: { select: { code: true } } },
    }),
    getVenueBaseTierLegacy(venueId),
    venueIsExemptFromPlanGating(venueId),
    grantedCapabilityCodes(venueId),
  ])

  const now = new Date()
  const venueFeatureByCode = new Map(
    venueFeatures.map(vf => [
      vf.feature.code,
      { active: vf.active, endDate: vf.endDate, suspendedAt: vf.suspendedAt, gracePeriodEndsAt: vf.gracePeriodEndsAt },
    ]),
  )

  const isPlanTierCode = (code: string): boolean => (PAID_PLAN_TIER_CODES as readonly string[]).includes(code)

  const tierGrants = (code: string): boolean => {
    if (isPlanTierCode(code)) return false
    if (isExempt) return true
    if ((FREE_TIER_CODES as readonly string[]).includes(code)) return true
    return commercialCodes.includes(code) || (baseTier != null && elPlanConcede(baseTier, code))
  }

  return features.reduce<Record<string, unknown>>((acc, feature) => {
    const venueFeature = venueFeatureByCode.get(feature.code)
    const individualState = resolveFeatureGateState(venueFeature, now)
    const grantedByBasePlan = tierGrants(feature.code) && !ACCESS_GRANTING_STATES.has(individualState)
    const state: FeatureGateState = grantedByBasePlan ? 'ACTIVE' : individualState

    acc[feature.code] = {
      code: feature.code,
      name: feature.name,
      description: feature.description || feature.name,
      monthlyPrice: feature.monthlyPrice.toString(),
      currency: 'MXN',
      trialDays: 14,
      state,
      trialEndsAt: state === 'TRIALING' && venueFeature?.endDate ? venueFeature.endDate.toISOString() : null,
      stripePriceId: feature.stripePriceId || null,
      checkoutUrl: `/api/v1/dashboard/venues/${venueId}/features`,
    }
    return acc
  }, {})
}

// ───────────────────────── venueFeature.dashboard.service.ts ─────────────────────────

export async function assertNoIncluidaEnElPlan(venueId: string, featureCodes: string[]): Promise<void> {
  const tier = await getVenueBaseTierLegacy(venueId)
  const commercialCodes = new Set(await grantedCapabilityCodes(venueId))
  const yaIncluidas = featureCodes.filter(
    code => commercialCodes.has(code) || (tier ? elPlanConcede(tier, code) : (FREE_TIER_CODES as readonly string[]).includes(code)),
  )
  if (yaIncluidas.length > 0) {
    throw new ConflictError(`Tu plan ya incluye ${yaIncluidas.join(', ')}: no hace falta contratarlo aparte.`, 'FEATURE_INCLUDED_IN_PLAN', {
      featureCodes: yaIncluidas,
      tier: tier ?? 'FREE',
    })
  }
}

export async function getVenueFeatureStatus(venueId: string) {
  const venue = await prisma.venue.findUnique({
    where: { id: venueId },
    select: {
      id: true,
      name: true,
      stripeCustomerId: true,
      stripePaymentMethodId: true,
      ...GRANDFATHER_SELECT,
      features: { where: { active: true }, include: { feature: true } },
    },
  })

  if (!venue) throw new NotFoundError(`Venue with ID ${venueId} not found`)

  const allFeatures = await prisma.feature.findMany({ where: { active: true } })

  const activeFeatureIds = venue.features.map(vf => vf.featureId)
  const availableFeatures = allFeatures.filter(f => !activeFeatureIds.includes(f.id))

  const baseTier = await getVenueBaseTierLegacy(venueId)
  const isGrandfathered = resolveGrandfathered(venue)
  const isPlanTierCode = (code: string): boolean => (PAID_PLAN_TIER_CODES as readonly string[]).includes(code)
  const contractCodes = new Set(await grantedCapabilityCodes(venueId))
  const tierGrants = (code: string): boolean => {
    if (isPlanTierCode(code)) return false
    if ((CODIGOS_DE_PILOTO as readonly string[]).includes(code)) return false
    if (isGrandfathered) return true
    if ((FREE_TIER_CODES as readonly string[]).includes(code)) return true
    return baseTier != null && elPlanConcede(baseTier, code)
  }
  const basePlanGrantedFeatures = availableFeatures.filter(f => tierGrants(f.code) || contractCodes.has(f.code))
  const basePlanGrantedIds = new Set(basePlanGrantedFeatures.map(f => f.id))
  const lockedAvailableFeatures = availableFeatures.filter(f => !basePlanGrantedIds.has(f.id))

  const previousFeatures = await prisma.venueFeature.findMany({
    where: { venueId, featureId: { in: availableFeatures.map(f => f.id) } },
    select: { featureId: true },
  })
  const previousFeatureIds = new Set(previousFeatures.map(vf => vf.featureId))

  // Adaptación: la copia no consulta Stripe. Con tarjeta guardada la vieja la leía de Stripe; aquí se niega a contestar.
  if (venue.stripePaymentMethodId) throw new Error('reglaDeAccesoAnterior: el panel de un negocio con tarjeta guardada consulta Stripe')
  const paymentMethod: { brand: string; last4: string; expMonth: number; expYear: number } | null = null

  return {
    venueId: venue.id,
    venueName: venue.name,
    hasStripeCustomer: !!venue.stripeCustomerId,
    hasPaymentMethod: !!venue.stripePaymentMethodId,
    paymentMethod,
    activeFeatures: [
      ...venue.features.map(vf => ({
        id: vf.id,
        venueId: vf.venueId,
        featureId: vf.feature.id,
        feature: { id: vf.feature.id, code: vf.feature.code, name: vf.feature.name, description: vf.feature.description },
        active: vf.active,
        monthlyPrice: vf.monthlyPrice,
        startDate: vf.startDate,
        endDate: vf.endDate,
        stripeSubscriptionId: vf.stripeSubscriptionId,
        stripePriceId: vf.stripePriceId,
        accessGranted: daAcceso(vf),
        gracePeriodEndsAt: vf.gracePeriodEndsAt,
        suspendedAt: vf.suspendedAt,
      })),
      ...basePlanGrantedFeatures.map(f => ({
        id: `${tierGrants(f.code) ? 'baseplan' : 'contract'}:${f.code}`,
        venueId: venue.id,
        featureId: f.id,
        feature: { id: f.id, code: f.code, name: f.name, description: f.description },
        active: true,
        monthlyPrice: f.monthlyPrice,
        startDate: null,
        endDate: null,
        stripeSubscriptionId: null,
        stripePriceId: f.stripePriceId,
        grantedByBasePlan: tierGrants(f.code),
        grantedByContract: contractCodes.has(f.code),
      })),
    ],
    availableFeatures: lockedAvailableFeatures.map(f => ({
      id: f.id,
      code: f.code,
      name: f.name,
      description: f.description,
      monthlyPrice: f.monthlyPrice,
      stripeProductId: f.stripeProductId,
      stripePriceId: f.stripePriceId,
      hadPreviously: previousFeatureIds.has(f.id),
    })),
  }
}

// ───────────────────────── hybridFeatureGrid.service.ts ─────────────────────────

type FeatureAccessSource = 'GRANDFATHERED' | 'FREE' | 'PLAN' | 'CONTRACT' | 'STANDALONE' | 'NONE'

interface FeatureAccess {
  source: FeatureAccessSource
  contractId: string | null
  paidThrough: string | null
  cancelAt: string | null
}

interface ContractRef {
  id: string
  planTier: string | null
  paidThrough: Date | null
  cancelAt: Date | null
}

const accessOf = (source: FeatureAccessSource, contract?: ContractRef): FeatureAccess => ({
  source,
  contractId: contract?.id ?? null,
  paidThrough: contract?.paidThrough?.toISOString() ?? null,
  cancelAt: contract?.cancelAt?.toISOString() ?? null,
})

function resolveFeatureAccess(
  entry: FeatureCatalogEntry,
  venue: { grandfathered: boolean; legacyTier: BaseTier | null; contracts: Map<string, ContractRef>; granted: ReadonlySet<string> },
): FeatureAccess {
  if (venue.grandfathered) return accessOf('GRANDFATHERED')
  const code = entry.featureCode
  if (entry.offering === 'INCLUDED' || (code && (FREE_TIER_CODES as readonly string[]).includes(code))) return accessOf('FREE')
  const contract = code ? venue.contracts.get(code) : undefined
  if (entry.offering === 'CONTACT') return contract ? accessOf('CONTRACT', contract) : accessOf('NONE')
  if (!code) return accessOf('NONE')
  if (contract?.planTier) return accessOf('PLAN', contract)
  if (venue.legacyTier && elPlanConcede(venue.legacyTier, code)) return accessOf('PLAN')
  if (contract) return accessOf('CONTRACT', contract)
  if (venue.granted.has(code)) return accessOf('STANDALONE')
  return accessOf('NONE')
}

/** Las `entries` de `getHybridFeatureGrid`, sólo con `id` y `access` (las ofertas no son de la regla). */
export async function accesoDeLaCuadricula(venueId: string): Promise<{ id: string; featureCode: string | null; access: FeatureAccess }[]> {
  const venue = await prisma.venue.findUnique({
    where: { id: venueId },
    select: { seatCapExempt: true, organization: { select: { id: true, createdAt: true, seatCapExempt: true } } },
  })
  if (!venue?.organization) throw new NotFoundError('Negocio no encontrado.')
  const now = new Date()
  const [legacyTier, granted, grants] = await Promise.all([
    getVenueBaseTierLegacy(venueId),
    getVenueGrantedFeatureCodes(venueId),
    prisma.capabilityGrant.findMany({
      where: { venueId, revokedAt: null, startsAt: { lte: now }, endsAt: { gt: now }, contractId: { not: null } },
      select: { featureCode: true, contract: { select: { id: true, planTier: true, paidThrough: true, cancelAt: true } } },
      orderBy: { id: 'asc' },
      take: 1001,
    }),
  ])
  if (grants.length > 1000) throw new ConflictError('No pudimos revisar todos los accesos del negocio.', 'HYBRID_ACCESS_UNVERIFIED')
  const contracts = new Map<string, ContractRef>()
  for (const grant of grants) if (grant.contract && !contracts.has(grant.featureCode)) contracts.set(grant.featureCode, grant.contract)
  const context = { grandfathered: resolveGrandfathered(venue), legacyTier, contracts, granted: new Set(granted) }

  return FEATURE_CATALOG.filter(entry => !RETIRADAS_DE_LA_VENTA.includes(entry.id)).map(entry => ({
    id: entry.id,
    featureCode: entry.featureCode,
    access: resolveFeatureAccess(entry, context),
  }))
}

// ───────────────────────── basePlan.service.ts (ronda de arreglos, Codex b1 #4) ─────────────────────────

async function getContractBaseTier(venueId: string): Promise<BaseTier | null> {
  const now = new Date()
  const grant = await prisma.capabilityGrant.findFirst({
    where: {
      venueId,
      revokedAt: null,
      startsAt: { lte: now },
      endsAt: { gt: now },
      contract: { venueId, endedAt: null, planTier: { in: ['PRO', 'PREMIUM'] } },
    },
    orderBy: [{ contract: { planTier: 'asc' } }, { id: 'asc' }],
    select: { contract: { select: { planTier: true } } },
  })
  const tier = grant?.contract?.planTier
  return tier === 'PRO' || tier === 'PREMIUM' ? tier : null
}

export async function getVenueBaseTier(venueId: string, options: { legacyOnly?: boolean } = {}): Promise<BaseTier | null> {
  const rows = await prisma.venueFeature.findMany({
    where: { venueId, feature: { code: { in: [...PAID_PLAN_TIER_CODES] } } },
    select: { active: true, suspendedAt: true, endDate: true, gracePeriodEndsAt: true, feature: { select: { code: true } } },
  })
  const now = new Date()
  let hasPro = false
  for (const r of rows) {
    if (!isActiveWindow(r, now)) continue
    if (r.feature.code === 'PLAN_PREMIUM') return 'PREMIUM'
    if (r.feature.code === 'PLAN_PRO') hasPro = true
  }
  const commercial = options.legacyOnly ? null : await getContractBaseTier(venueId)
  return commercial === 'PREMIUM' ? 'PREMIUM' : hasPro || commercial === 'PRO' ? 'PRO' : null
}

type ClientPlanTier = 'FREE' | 'PRO' | 'PREMIUM' | 'ENTERPRISE'

export interface VenuePlanInfo {
  tier: ClientPlanTier
  grandfathered: boolean
  exempt: boolean
  grantedFeatureCodes?: string[]
  accessSchemaVersion?: 1
  accessObservedAt?: string
  commercialPlanTier?: 'PRO' | 'PREMIUM' | null
}

export async function getVenuePlanInfo(venueId: string): Promise<VenuePlanInfo> {
  const accessObservedAt = new Date().toISOString()
  const [commercialTier, venue, individualCodes, legacyTier, billingPlan] = await Promise.all([
    getContractBaseTier(venueId),
    prisma.venue.findUnique({ where: { id: venueId }, select: { ...GRANDFATHER_SELECT, status: true } }),
    getVenueGrantedFeatureCodes(venueId),
    getVenueBaseTier(venueId, { legacyOnly: true }),
    prisma.hybridContract.findFirst({
      where: {
        venueId,
        endedAt: null,
        planTier: { in: ['PRO', 'PREMIUM'] },
        OR: [{ cancelAt: null }, { cancelAt: { gt: new Date() } }],
      },
      select: { planTier: true },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    }),
  ])
  const grandfathered = resolveGrandfathered(venue)
  const exempt = grandfathered || (venue != null && (DEMO_VENUE_STATUSES as readonly string[]).includes(venue.status as string))
  const grantedFeatureCodes = [
    ...new Set([
      ...individualCodes,
      ...FREE_TIER_CODES,
      ...[...LEGACY_PLAN_CODES].filter(code => legacyTier && elPlanConcede(legacyTier, code)),
    ]),
  ].sort()
  const tier = legacyTier === 'PREMIUM' || commercialTier === 'PREMIUM' ? 'PREMIUM' : (legacyTier ?? commercialTier ?? 'FREE')
  const commercialPlanTier = billingPlan?.planTier === 'PRO' || billingPlan?.planTier === 'PREMIUM' ? billingPlan.planTier : null
  return { tier, grandfathered, exempt, grantedFeatureCodes, accessSchemaVersion: 1, accessObservedAt, commercialPlanTier }
}

// ───────────────────────── checkFeatureAccess.middleware.ts (ronda de arreglos, Codex b1 #4) ─────────────────────────

export function checkFeatureAccess(featureCode: string) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const authContext = (req as any).authContext

      if (!authContext || !authContext.userId) {
        res.status(401).json({ error: 'Unauthorized', message: 'No venue context found' })
        return
      }

      const venueId = resolveRequestVenueId(req, authContext)
      if (!venueId) {
        res.status(401).json({ error: 'Unauthorized', message: 'No venue context found' })
        return
      }

      if (await requestIsSuperAdmin(authContext)) {
        ;(req as any).venueFeature = { featureCode, grantedBy: 'SUPERADMIN' }
        return next()
      }

      if (await venueIsExemptFromPlanGating(venueId)) {
        ;(req as any).venueFeature = { featureCode, grantedBy: 'GRANDFATHERED_OR_DEMO' }
        return next()
      }

      const venueFeature = await prisma.venueFeature.findFirst({
        where: { venueId, feature: { code: featureCode } },
        include: { feature: true },
      })

      if (!venueFeature || !venueFeature.active) {
        if (await venueHasFeatureAccess(venueId, featureCode)) {
          ;(req as any).venueFeature = { featureCode, grantedBy: 'EFFECTIVE_ACCESS' }
          return next()
        }

        res.status(403).json({
          error: 'Feature not available',
          message: `This venue does not have access to the ${featureCode} feature. Please subscribe to enable this feature.`,
          featureCode,
          subscriptionRequired: true,
        })
        return
      }

      const now = new Date()
      if (!daAcceso(venueFeature, now)) {
        if (await venueHasFeatureAccess(venueId, featureCode)) {
          ;(req as any).venueFeature = { featureCode, grantedBy: 'BASE_PLAN' }
          return next()
        }
      }

      if (!daAcceso(venueFeature, now) && !venueFeature.suspendedAt && !venueFeature.gracePeriodEndsAt) {
        res.status(403).json({
          error: 'Feature trial expired',
          message: `Your trial for ${venueFeature.feature.name} has expired. Please add a payment method to continue using this feature.`,
          featureCode,
          featureName: venueFeature.feature.name,
          trialExpired: true,
          expirationDate: venueFeature.endDate,
        })
        return
      }

      if (!daAcceso(venueFeature, now)) {
        res.status(403).json({
          error: 'Subscription suspended',
          message: `Your subscription for ${venueFeature.feature.name} has been suspended due to payment failure. Please update your payment method to restore access.`,
          featureCode,
          featureName: venueFeature.feature.name,
          suspended: true,
          suspendedAt: venueFeature.suspendedAt,
          gracePeriodEndsAt: venueFeature.gracePeriodEndsAt,
          paymentFailureCount: venueFeature.paymentFailureCount,
        })
        return
      }

      ;(req as any).venueFeature = {
        id: venueFeature.id,
        featureCode,
        featureName: venueFeature.feature.name,
        isTrialing: !!venueFeature.endDate,
        trialEndsAt: venueFeature.endDate,
        subscriptionId: venueFeature.stripeSubscriptionId,
      }

      next()
    } catch {
      res.status(500).json({ error: 'Internal server error', message: 'Failed to verify feature access' })
    }
  }
}
