import { Decimal } from '@prisma/client/runtime/library'
import { FEATURE_CATALOG } from '@/config/featureCatalog'
import { BadRequestError, ConflictError } from '@/errors/AppError'
import { FREE_TIER_CODES } from '@/services/access/basePlan.service'
import { CODIGOS_EDITABLES, elPlanTraeAlComprar, type Repartos } from '@/services/access/repartoDePlanes'
import { HybridOfferDefinition } from './hybridOffer.schema'
import { previewHybridOffer } from './hybridOffer.service'

// Error messages reach the customer: name capabilities as the catalog does, not by internal code.
const featureName = (code: string) => FEATURE_CATALOG.find(entry => entry.featureCode === code)?.name ?? code

export type QuotePublication = {
  id: string
  name: string
  definitionHash: string
  definition: HybridOfferDefinition
  includedFeatureCodes: string[]
}
export type QuoteLine = {
  publicationId: string
  name: string
  definitionHash: string
  kind: HybridOfferDefinition['kind']
  planTier: 'PRO' | 'PREMIUM' | null
  featureCodes: string[]
  terms: HybridOfferDefinition['terms']
  /**
   * Planes libres (A5): SÓLO en la línea de un plan por su id (v2), y entonces `planTier` es null. Una línea de hoy no los trae
   * (ni como `undefined`): se serializa byte a byte igual y una cotización abierta antes del deploy conserva su hash al aceptarse.
   */
  planId?: string
  interval?: HybridOfferDefinition['terms']['interval']
}

type LineaQueTrae = Pick<QuoteLine, 'planTier' | 'planId' | 'featureCodes'>

/**
 * Lo que trae una línea de la compra: un suelto, sus funciones; una línea de plan, su composición congelada y, por la regla 6, lo que
 * la vigente de su plan trae (Task 12): nunca se cobran Pro y CFDI suelta si ese Pro ya da CFDI por la vigente (Codex r7 #4).
 */
export function loQueTraeLaLinea(line: LineaQueTrae, r: Repartos): string[] {
  // Un plan por su id trae su composición congelada: su versión ya la decidió, la vigente no le suma nada.
  if (line.planId) return line.featureCodes
  const tier = line.planTier
  if (!tier) return line.featureCodes
  return [...new Set([...line.featureCodes, ...CODIGOS_EDITABLES.filter(code => elPlanTraeAlComprar(tier, code, r))])].sort()
}

/**
 * 🔴 El primer código de un renglón SUELTO que ya está incluido: lo tiene el negocio (`yaTiene`, calculado sin lo que la compra
 * reemplaza), lo trae la línea de plan que entra (en cualquier orden) u otro suelto ya lo cobra; `null` si ninguno. Una línea de plan
 * nunca se frena aquí (Codex r2 #3, r3 #6): su solape con una suelta que sigue cobrando lo frena la compatibilidad de obligaciones.
 */
export function sueltaYaIncluida(lines: LineaQueTrae[], yaTiene: readonly string[], r: Repartos): string | null {
  const plan = lines.find(esLineaDePlan)
  const seen = new Set([...yaTiene, ...(plan ? loQueTraeLaLinea(plan, r) : [])])
  for (const line of lines) {
    if (esLineaDePlan(line)) continue
    for (const code of line.featureCodes) {
      if (!(FREE_TIER_CODES as readonly string[]).includes(code) && seen.has(code)) return code
      seen.add(code)
    }
  }
  return null
}

export const esLineaDePlan = (line: LineaQueTrae) => Boolean(line.planTier || line.planId)

/** Provider-free: callers supply published terms and server-observed coverage, never browser prices. */
export function buildHybridQuote(input: {
  lines: Array<{ publication: QuotePublication; selectedFeatureCodes?: string[] }>
  /** Lo que el negocio ya tiene SIN lo que la compra reemplaza: filas, concesiones, suscripciones que se quedan y la regla del plan. */
  retainedFeatureCodes: string[]
  existing: Array<{ subscriptionId: string; featureCodes: string[] }>
  dropFeatureCodes: string[]
  /** Las versiones de la oferta (la vigente, estricta): lo que trae la línea de plan que entra. */
  repartos: Repartos
}) {
  // Eight products permit at most nine promotion transitions, within Stripe's ten-phase schedule ceiling.
  if (input.lines.length < 1 || input.lines.length > 8) throw new BadRequestError('Elige entre una y ocho ofertas por compra.')
  if (new Set(input.lines.map(line => line.publication.id)).size !== input.lines.length)
    throw new BadRequestError('No repitas ofertas en la compra.')
  const plans = input.lines.filter(line => line.publication.definition.kind === 'PLAN')
  if (plans.length > 1) throw new BadRequestError('Sólo puedes contratar un plan base.')
  // Planes libres (A5): una compra es mensual o anual, nunca las dos (un cobro, un periodo, un crédito).
  const interval = input.lines[0].publication.definition.terms.interval
  if (input.lines.some(line => line.publication.definition.terms.interval !== interval))
    throw new ConflictError('Una compra es mensual o anual, no las dos. Compra el plan anual por separado.', 'HYBRID_MIXED_INTERVALS')
  const planDefinition = plans[0]?.publication.definition
  const planCodes =
    planDefinition?.kind === 'PLAN'
      ? loQueTraeLaLinea(
          {
            planTier: planDefinition.planTier ?? null,
            planId: planDefinition.planId,
            featureCodes: plans[0].publication.includedFeatureCodes,
          },
          input.repartos,
        )
      : []
  const retained = [...new Set([...input.retainedFeatureCodes, ...FREE_TIER_CODES])]
  const lines: QuoteLine[] = input.lines.map(({ publication, selectedFeatureCodes = [] }) => {
    const definition = publication.definition
    let featureCodes: string[]
    if (definition.kind === 'PLAN') {
      if (selectedFeatureCodes.length) throw new BadRequestError('El plan tiene una composición fija.')
      featureCodes = [...publication.includedFeatureCodes].sort()
    } else {
      const preview = previewHybridOffer({
        offer: definition,
        selectedFeatureCodes,
        scenario: { planTier: 'FREE', grantedFeatureCodes: [...new Set([...retained, ...planCodes])] },
      })
      // A missing dependency is not decided per line: the quote checks it, with dates, over the whole purchase (spec §4.2).
      const issues = preview.selection.issues.filter(issue => issue.code !== 'MISSING_DEPENDENCY')
      if (issues.length) throw new BadRequestError(issues.map(issue => issue.message).join(' '))
      featureCodes = preview.selection.featureCodes
    }
    return {
      publicationId: publication.id,
      name: publication.name,
      definitionHash: publication.definitionHash,
      kind: definition.kind,
      planTier: definition.kind === 'PLAN' ? (definition.planTier ?? null) : null,
      featureCodes,
      terms: definition.terms,
      ...(definition.kind === 'PLAN' && definition.planId ? { planId: definition.planId, interval: definition.terms.interval } : {}),
    }
  })
  const repetida = sueltaYaIncluida(lines, retained, input.repartos)
  if (repetida) throw new BadRequestError(`${featureName(repetida)} ya está incluida; no se cobra otra vez.`)
  // Lo que el negocio tendrá: lo que conserva, lo que trae el plan que entra (con la vigente) y cada renglón.
  const seen = new Set([...retained, ...planCodes, ...lines.flatMap(line => line.featureCodes)])
  const oldCodes = new Set(input.existing.flatMap(source => source.featureCodes))
  const dropped = [...new Set(input.dropFeatureCodes)].sort()
  if (dropped.some(code => !oldCodes.has(code) || seen.has(code)))
    throw new BadRequestError('La lista de funciones que dejarás no coincide con el cambio.')
  const missing = [...oldCodes].filter(code => !seen.has(code) && !dropped.includes(code))
  if (missing.length)
    throw new BadRequestError(
      `El paquete se reemplaza completo. Conserva estas funciones en otra oferta o confirma que las dejas: ${missing.map(featureName).join(', ')}.`,
      'HYBRID_PARTIAL_ABSORPTION',
      // Planes libres B2-S2 (Codex d3 plan r1 #11): los códigos, para que «Tu plan» confirme «Dejarás: …» y recotice con ellos.
      { featureCodes: [...missing].sort() },
    )
  return {
    schemaVersion: 1 as const,
    currency: 'MXN' as const,
    interval,
    taxIncluded: true as const,
    total: lines.reduce((sum, line) => sum.add(line.terms.price), new Decimal(0)).toFixed(2),
    lines,
    featureCodes: [...new Set(lines.flatMap(line => line.featureCodes))].sort(),
    replaces: [...new Set(input.existing.map(source => source.subscriptionId))].sort(),
    droppedFeatureCodes: dropped,
  }
}

/** A bundle remains one paid unit. Never invent an equal per-capability price to compute its credit. */
export function unusedPaidCredit(input: {
  paid: string
  refunded: string
  alreadyCredited: string
  start: number
  end: number
  effectiveAt: number
}): string {
  const amounts = [input.paid, input.refunded, input.alreadyCredited].map(amount => new Decimal(amount))
  if (
    amounts.some(amount => !amount.isFinite() || amount.isNegative()) ||
    ![input.start, input.end, input.effectiveAt].every(Number.isSafeInteger) ||
    input.end <= input.start
  )
    throw new BadRequestError('La cobertura pagada no permite calcular un crédito seguro.')
  const [paid, refunded, credited] = amounts
  const remaining = Math.max(0, input.end - Math.max(input.start, input.effectiveAt))
  return Decimal.max(
    0,
    Decimal.max(0, paid.sub(refunded))
      .mul(remaining)
      .div(input.end - input.start)
      .sub(credited),
  )
    .toDecimalPlaces(2, Decimal.ROUND_DOWN)
    .toFixed(2)
}
