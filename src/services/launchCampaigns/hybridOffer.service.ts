import { createHash } from 'crypto'
import { FEATURE_CATALOG, type FeatureCatalogEntry } from '@/config/featureCatalog'
import { BadRequestError, ConflictError } from '@/errors/AppError'
import { elPlanConcede, FREE_TIER_CODES, type BaseTier } from '@/services/access/basePlan.service'
import { CODIGOS_EDITABLES, REPARTO_V1, type RepartoDePlanes, type VersionPublicada } from '@/services/access/repartoDePlanes'
import { listFeatureCatalog } from './featureCatalog.service'
import { HYBRID_DEPENDENCIES as dependencies } from './hybridDependencies'
import { hybridOfferDefinition, hybridOfferPreviewBody } from './hybridOffer.schema'

const catalogByCode = new Map(FEATURE_CATALOG.filter(entry => entry.featureCode).map(entry => [entry.featureCode!, entry]))

/**
 * What a plan of `tier` brings: the free functions plus the configurable ones its tier concedes. A function sold by quote
 * (CONTACT: white label, master catalog) never comes with a plan — a module or an organization entitlement grants it, even
 * where the legacy tier rule would concede it. ONE rule for a published plan and for the classic plan a venue pays today:
 * with two, a Pro → Premium quote listed «Funciones que dejarás» the venue never had.
 *
 * Task 12c: an editable function comes with the plan when `reparto` (an offer version's lists) puts it in `tier`; the rest keep
 * the fixed rule. The default, the v1 snapshot, answers exactly like the fixed rule (`REPARTO_V1` mirrors it, by test).
 */
export function planIncludes(
  plan: BaseTier | { planId: string },
  entry: FeatureCatalogEntry,
  funciones: FuncionesDeLaOferta = REPARTO_V1,
): boolean {
  // Planes libres (A5): un plan por su id trae EXACTAMENTE la lista de su versión (`porPlan`), que sólo admite funciones
  // configurables; lo gratis llega a todos por el plan Gratis, no por esta lista.
  if (typeof plan === 'object')
    return entry.featureCode ? funcionesDelPlan(plan.planId, funciones).includes(entry.featureCode) : entry.minimumTier === 'FREE'
  const reparto = repartoDe(funciones)
  if (entry.minimumTier === 'FREE') return true
  if (entry.offering !== 'CONFIGURABLE' || !entry.featureCode) return false
  return CODIGOS_EDITABLES.includes(entry.featureCode) ? reparto[plan].includes(entry.featureCode) : elPlanConcede(plan, entry.featureCode)
}

/** Las listas de una oferta: un reparto (Gratis, Pro y Premium, lo de hoy) o las de una versión publicada, cada plan por su id (A4). */
export type FuncionesDeLaOferta = RepartoDePlanes | Pick<VersionPublicada, 'reparto' | 'porPlan'>

const repartoDe = (f: FuncionesDeLaOferta): RepartoDePlanes => ('porPlan' in f ? f.reparto : f)

/** 🔴 La lista de un plan por su id. Si la versión no lo trae, truena: una lista vacía publicaría un plan sin funciones. */
function funcionesDelPlan(planId: string, f: FuncionesDeLaOferta): readonly string[] {
  const lista = 'porPlan' in f && Object.prototype.hasOwnProperty.call(f.porPlan, planId) ? f.porPlan[planId] : undefined
  if (!lista) throw new BadRequestError(`La versión de la oferta no trae el plan ${planId}.`, 'HYBRID_OFFER_PLAN_UNKNOWN')
  return lista
}
type SelectionIssue = { code: string; message: string; featureCode?: string; requiredFeatureCode?: string }

function assertDistinct(codes: string[]) {
  if (new Set(codes).size !== codes.length)
    throw new BadRequestError('No repitas funciones en la oferta o selección.', 'HYBRID_OFFER_DUPLICATE')
}

/**
 * Freeze the sale's composition. Presentation catalog updates cannot change an accepted publication. A PLAN publication freezes
 * what `reparto` gives its tier (Task 12c): the plan lists pass their version's, a new plan promotion the vigente's. Without it, the
 * v1 snapshot (= the fixed rule): only for validating a draft, comparing hashes, or the plan lists before the offer had a version.
 */
export function compileHybridPublication(input: unknown, reparto: FuncionesDeLaOferta = REPARTO_V1) {
  const parsed = hybridOfferDefinition.safeParse(input)
  if (!parsed.success) throw new BadRequestError('La definición de la oferta no es válida.', 'HYBRID_OFFER_INVALID')
  const definition = parsed.data
  // Planes libres (A5): un plan por su id compone con las listas de su versión. Lo demás, como hoy: la vista previa sin listas.
  const plan = definition.kind === 'PLAN' ? (definition.planId ? { planId: definition.planId } : definition.planTier!) : null
  const preview = previewHybridOffer({ offer: definition }, typeof plan === 'object' && plan ? reparto : undefined)
  const includedFeatureCodes =
    plan !== null
      ? [...catalogByCode.values()]
          .filter(entry => planIncludes(plan, entry, reparto))
          .map(entry => entry.featureCode!)
          .sort()
      : definition.kind === 'FEATURES'
        ? [...definition.featureCodes].sort()
        : []
  if (definition.kind === 'FEATURES') {
    // Spec §4.2 rule 1: one function publishes without its dependency; the quote checks it, with dates, over the purchase.
    const issues = preview.selection.issues.filter(issue => definition.featureCodes.length > 1 || issue.code !== 'MISSING_DEPENDENCY')
    if (issues.length) throw new BadRequestError(issues.map(issue => issue.message).join(' '), 'HYBRID_OFFER_COMPOSITION')
  }
  if (definition.kind === 'CHOICE_BUNDLE') {
    for (const code of definition.eligibleFeatureCodes) {
      const required = dependencies[code] ?? []
      if (required.some(dependency => !definition.eligibleFeatureCodes.includes(dependency))) {
        throw new BadRequestError(`${code} requiere una dependencia fuera de la oferta.`, 'HYBRID_OFFER_COMPOSITION')
      }
      if (1 + required.length > definition.choiceCount) {
        throw new BadRequestError('La cantidad a elegir no alcanza para incluir las dependencias.', 'HYBRID_OFFER_COMPOSITION')
      }
    }
  }
  return { definition, definitionHash: preview.definitionHash, includedFeatureCodes }
}

/**
 * A reviewable draft contract, not a published offer, accepted quote, or authorization to charge/grant access. `reparto` (Task 14):
 * the lists the offer will be published with (the vigente's), for a PLAN offer's composition; without it, the v1 snapshot as before.
 */
export function previewHybridOffer(input: unknown, funciones?: FuncionesDeLaOferta) {
  const reparto = funciones && repartoDe(funciones)
  const parsed = hybridOfferPreviewBody.safeParse(input)
  if (!parsed.success) {
    throw new BadRequestError(
      parsed.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('. '),
      'HYBRID_OFFER_INVALID',
    )
  }
  const { offer, selectedFeatureCodes, scenario, catalog, expectedDefinitionHash } = parsed.data
  if (offer.terms.promotionCycles === null && offer.terms.renewal.kind !== 'SAME_PRICE') {
    throw new BadRequestError(
      'Indica cuántos ciclos dura la promoción antes de cambiar el precio o terminar.',
      'HYBRID_OFFER_RENEWAL_REQUIRED',
    )
  }
  const offeredCodes = offer.kind === 'CHOICE_BUNDLE' ? offer.eligibleFeatureCodes : offer.kind === 'FEATURES' ? offer.featureCodes : []
  assertDistinct(offeredCodes)
  assertDistinct(selectedFeatureCodes)
  assertDistinct(scenario.grantedFeatureCodes)
  for (const code of offeredCodes) {
    const entry = catalogByCode.get(code)
    if (!entry || entry.offering !== 'CONFIGURABLE') {
      throw new BadRequestError(
        `La función ${code} no admite esta oferta: es base, asistida o no existe en el catálogo.`,
        'HYBRID_OFFER_FEATURE_UNAVAILABLE',
      )
    }
  }
  for (const code of scenario.grantedFeatureCodes) {
    if (!catalogByCode.has(code))
      throw new BadRequestError(`Función desconocida en el escenario: ${code}.`, 'HYBRID_OFFER_INVALID_SCENARIO')
  }
  if (offer.kind === 'CHOICE_BUNDLE' && offer.choiceCount > offeredCodes.length) {
    throw new BadRequestError('La cantidad a elegir supera las funciones de la oferta.', 'HYBRID_OFFER_CHOICE_COUNT')
  }
  if (offer.kind !== 'CHOICE_BUNDLE' && selectedFeatureCodes.length > 0) {
    throw new BadRequestError(
      'Esta oferta tiene una composición fija y no permite seleccionar otras funciones.',
      'HYBRID_OFFER_FIXED_SELECTION',
    )
  }
  if (selectedFeatureCodes.some(code => !offeredCodes.includes(code))) {
    throw new BadRequestError('La selección contiene funciones ajenas a esta oferta.', 'HYBRID_OFFER_SELECTION_OUTSIDE')
  }

  const canonicalOffer =
    offer.kind === 'CHOICE_BUNDLE'
      ? { ...offer, eligibleFeatureCodes: [...offeredCodes].sort() }
      : offer.kind === 'FEATURES'
        ? { ...offer, featureCodes: [...offeredCodes].sort() }
        : offer
  const definitionHash = createHash('sha256')
    .update(JSON.stringify({ offer: canonicalOffer, catalog: FEATURE_CATALOG, dependencies }))
    .digest('hex')
  if (expectedDefinitionHash && expectedDefinitionHash !== definitionHash) {
    throw new ConflictError('La definición cambió. Revisa de nuevo las funciones, el precio y la renovación.', 'HYBRID_OFFER_STALE')
  }

  const alreadyIncluded = (code: string) =>
    (FREE_TIER_CODES as readonly string[]).includes(code) ||
    scenario.grantedFeatureCodes.includes(code) ||
    (reparto && CODIGOS_EDITABLES.includes(code)
      ? reparto[scenario.planTier].includes(code)
      : scenario.planTier !== 'FREE' && elPlanConcede(scenario.planTier, code))
  const selected = (offer.kind === 'CHOICE_BUNDLE' ? selectedFeatureCodes : offeredCodes).slice().sort()
  const eligibleCount = offeredCodes.filter(code => !alreadyIncluded(code)).length
  const eligibleSelectedCount = selected.filter(code => !alreadyIncluded(code)).length
  const issues: SelectionIssue[] = []
  if (offer.kind === 'CHOICE_BUNDLE') {
    if (selected.length !== offer.choiceCount)
      issues.push({ code: 'CHOICE_COUNT', message: `Elige exactamente ${offer.choiceCount} funciones distintas.` })
    if (eligibleCount < offer.choiceCount)
      issues.push({
        code: 'INSUFFICIENT_ELIGIBLE_FEATURES',
        message: `Quedan ${eligibleCount} funciones disponibles; esta oferta requiere ${offer.choiceCount}.`,
      })
  }
  for (const code of selected) {
    if (alreadyIncluded(code))
      issues.push({
        code: 'ALREADY_INCLUDED',
        featureCode: code,
        message: `${catalogByCode.get(code)!.name} ya está incluida y no consume un lugar.`,
      })
    for (const requiredCode of dependencies[code] ?? []) {
      if (!selected.includes(requiredCode) && !alreadyIncluded(requiredCode)) {
        issues.push({
          code: 'MISSING_DEPENDENCY',
          featureCode: code,
          requiredFeatureCode: requiredCode,
          message: `${catalogByCode.get(code)!.name} requiere ${catalogByCode.get(requiredCode)!.name}. Inclúyela en tu selección o contrátala previamente.`,
        })
      }
    }
  }
  const catalogIds =
    offer.kind === 'PLAN'
      ? FEATURE_CATALOG.filter(entry => planIncludes(offer.planId ? { planId: offer.planId } : offer.planTier!, entry, funciones)).map(
          entry => entry.id,
        )
      : offeredCodes
  const page = listFeatureCatalog(catalog, catalogIds)
  return {
    mode: 'PREVIEW_ONLY' as const,
    purchaseAvailable: false as const,
    definitionHash,
    kind: offer.kind,
    terms: offer.terms,
    selection: {
      featureCodes: selected,
      requiredCount: offer.kind === 'CHOICE_BUNDLE' ? offer.choiceCount : null,
      eligibleCount,
      eligibleSelectedCount,
      valid: issues.length === 0,
      issues,
    },
    catalog: {
      ...page,
      items: page.items.map(entry => ({
        ...entry,
        alreadyIncluded: entry.featureCode ? alreadyIncluded(entry.featureCode) : true,
        requiredFeatureCodes: entry.featureCode ? (dependencies[entry.featureCode] ?? []) : [],
      })),
    },
    requirements: selected.flatMap(code => {
      const entry = catalogByCode.get(code)!
      return entry.requirement ? [{ featureCode: code, message: entry.requirement }] : []
    }),
  }
}
