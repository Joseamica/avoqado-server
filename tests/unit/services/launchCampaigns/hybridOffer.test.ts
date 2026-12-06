import { createHash } from 'crypto'
import { FEATURE_CATALOG } from '@/config/featureCatalog'
import { funcionesClasicas, REPARTO_V1 } from '@/services/access/repartoDePlanes'
import { HYBRID_DEPENDENCIES } from '@/services/launchCampaigns/hybridDependencies'
import { hybridOfferDefinition } from '@/services/launchCampaigns/hybridOffer.schema'
import { compileHybridPublication, previewHybridOffer } from '@/services/launchCampaigns/hybridOffer.service'
import { productKeyOf } from '@/services/launchCampaigns/hybridProduct'
import { hybridHash } from '@/services/launchCampaigns/hybridProvider'

const codes = ['CFDI', 'INVENTORY_TRACKING', 'LOYALTY_PROGRAM', 'RESERVATIONS']
const terms = {
  currency: 'MXN',
  interval: 'MONTHLY',
  price: 250,
  taxIncluded: true,
  promotionCycles: 3,
  renewal: { kind: 'REPRICE', price: 490 },
}
const choice = (choiceCount = 3, price = 250) => ({
  schemaVersion: 1,
  kind: 'CHOICE_BUNDLE',
  eligibleFeatureCodes: codes,
  choiceCount,
  terms: { ...terms, price },
})

describe('Hybrid offer definitions and selection preview', () => {
  it.each([
    [1, 89],
    [2, 179.9],
    [3, 250],
    [4, 699],
  ])('accepts exactly %i choices at one total price of %s pesos', (count, price) => {
    const result = previewHybridOffer({ offer: choice(count, price), selectedFeatureCodes: codes.slice(0, count) })
    expect(result.selection.valid).toBe(true)
    expect(result.selection.requiredCount).toBe(count)
    expect(result.terms.price).toBe(price)
    expect(result.terms.renewal).toEqual({ kind: 'REPRICE', price: 490 })
    expect(result.purchaseAvailable).toBe(false)
    expect(result.mode).toBe('PREVIEW_ONLY')
  })

  it.each([[], codes.slice(0, 2), codes].map(selection => [selection]))(
    'explains incomplete/excess selections without changing the price',
    selectedFeatureCodes => {
      const result = previewHybridOffer({ offer: choice(), selectedFeatureCodes })
      expect(result.selection.valid).toBe(false)
      expect(result.selection.issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'CHOICE_COUNT' })]))
      expect(result.terms.price).toBe(250)
    },
  )

  it.each(
    [
      ['CFDI', 'CFDI'],
      ['CFDI', 'NO_SUCH_FEATURE'],
      ['CFDI', 'CHATBOT'],
      ['CFDI', 'UPSELL'],
    ].map(selection => [selection]),
  )('rejects duplicates and codes outside the offer: %j', selectedFeatureCodes => {
    expect(() => previewHybridOffer({ offer: choice(), selectedFeatureCodes })).toThrow(
      expect.objectContaining({
        statusCode: 400,
        code: selectedFeatureCodes[0] === selectedFeatureCodes[1] ? 'HYBRID_OFFER_DUPLICATE' : 'HYBRID_OFFER_SELECTION_OUTSIDE',
      }),
    )
  })

  it.each(['CHATBOT', 'BASE_POS', 'WHITE_LABEL_DASHBOARD', 'MASTER_CATALOG', 'ADVANCED_ANALYTICS', 'PLAN_PRO'])(
    'does not turn %s into a billable feature from presentation metadata',
    code => {
      expect(() => previewHybridOffer({ offer: { ...choice(1), eligibleFeatureCodes: [code] }, selectedFeatureCodes: [code] })).toThrow()
    },
  )

  it('excludes features included by a plan or another grant without spending a slot', () => {
    const result = previewHybridOffer({
      offer: choice(2),
      selectedFeatureCodes: ['CFDI', 'LOYALTY_PROGRAM'],
      scenario: { planTier: 'PRO', grantedFeatureCodes: ['CFDI'] },
    })
    expect(result.selection.valid).toBe(false)
    expect(result.selection.eligibleSelectedCount).toBe(0)
    expect(result.selection.issues.map(issue => issue.code)).toContain('INSUFFICIENT_ELIGIBLE_FEATURES')
    expect(result.catalog.items.find(entry => entry.featureCode === 'CFDI')?.alreadyIncluded).toBe(true)
    expect(result.catalog.items.find(entry => entry.featureCode === 'LOYALTY_PROGRAM')?.alreadyIncluded).toBe(true)
  })

  it('keeps selection independent of the visible catalog page and search', () => {
    const selectedFeatureCodes = codes.slice(0, 3)
    const result = previewHybridOffer({ offer: choice(), selectedFeatureCodes, catalog: { q: 'reservas', pageSize: 1 } })
    expect(result.catalog.total).toBe(1)
    expect(result.catalog.items[0].featureCode).toBe('RESERVATIONS')
    expect(result.selection.featureCodes).toEqual([...selectedFeatureCodes].sort())
    expect(result.selection.valid).toBe(true)
    expect(() => previewHybridOffer({ offer: choice(), catalog: { pageSize: 101 } })).toThrow()
  })

  it('requires paid dependencies to be selected or already included, without adding them or charging extra', () => {
    const offer = { ...choice(1), eligibleFeatureCodes: ['UPSELL_AI', 'UPSELL'] }
    const missing = previewHybridOffer({ offer, selectedFeatureCodes: ['UPSELL_AI'] })
    expect(missing.selection.valid).toBe(false)
    expect(missing.selection.issues).toContainEqual(
      expect.objectContaining({ code: 'MISSING_DEPENDENCY', featureCode: 'UPSELL_AI', requiredFeatureCode: 'UPSELL' }),
    )
    expect(missing.selection.featureCodes).toEqual(['UPSELL_AI'])
    expect(previewHybridOffer({ offer, selectedFeatureCodes: ['UPSELL_AI'], scenario: { planTier: 'PRO' } }).selection.valid).toBe(true)
    expect(previewHybridOffer({ offer: { ...offer, choiceCount: 2 }, selectedFeatureCodes: ['UPSELL_AI', 'UPSELL'] }).selection.valid).toBe(
      true,
    )
    const inventory = previewHybridOffer({
      offer: { ...choice(1), eligibleFeatureCodes: ['AUTO_REORDER'] },
      selectedFeatureCodes: ['AUTO_REORDER'],
    })
    expect(inventory.selection.issues).toContainEqual(expect.objectContaining({ requiredFeatureCode: 'INVENTORY_TRACKING' }))
  })

  it('pases de TotalPass requieren Reservas como cualquier otra dependencia (R36)', () => {
    const offer = { ...choice(1), eligibleFeatureCodes: ['AGGREGATOR_PASSES', 'RESERVATIONS'] }
    const missing = previewHybridOffer({ offer, selectedFeatureCodes: ['AGGREGATOR_PASSES'] })
    expect(missing.selection.valid).toBe(false)
    expect(missing.selection.issues).toContainEqual(
      expect.objectContaining({ code: 'MISSING_DEPENDENCY', featureCode: 'AGGREGATOR_PASSES', requiredFeatureCode: 'RESERVATIONS' }),
    )
    expect(
      previewHybridOffer({ offer, selectedFeatureCodes: ['AGGREGATOR_PASSES'], scenario: { grantedFeatureCodes: ['RESERVATIONS'] } })
        .selection.valid,
    ).toBe(true)
    expect(
      previewHybridOffer({ offer: { ...offer, choiceCount: 2 }, selectedFeatureCodes: ['AGGREGATOR_PASSES', 'RESERVATIONS'] }).selection
        .valid,
    ).toBe(true)
  })

  it('reports operational prerequisites separately from the commercial selection', () => {
    const result = previewHybridOffer({
      offer: { ...choice(1), eligibleFeatureCodes: ['SERIALIZED_INVENTORY'] },
      selectedFeatureCodes: ['SERIALIZED_INVENTORY'],
    })
    expect(result.selection.valid).toBe(true)
    expect(result.requirements).toEqual([
      expect.objectContaining({ featureCode: 'SERIALIZED_INVENTORY', message: expect.stringContaining('módulo') }),
    ])
    expect(result.purchaseAvailable).toBe(false)
  })

  it('fixes feature offers and plans without asking the customer to choose N', () => {
    const fixed = previewHybridOffer({ offer: { schemaVersion: 1, kind: 'FEATURES', featureCodes: codes.slice(0, 2), terms } })
    expect(fixed.selection.featureCodes).toEqual(codes.slice(0, 2).sort())
    expect(fixed.selection.valid).toBe(true)
    expect(fixed.selection.requiredCount).toBeNull()
    expect(() =>
      previewHybridOffer({
        offer: { schemaVersion: 1, kind: 'FEATURES', featureCodes: codes.slice(0, 2), terms },
        selectedFeatureCodes: ['RESERVATIONS'],
      }),
    ).toThrow()
    const plan = previewHybridOffer({ offer: { schemaVersion: 1, kind: 'PLAN', planTier: 'PRO', terms } })
    expect(plan.selection.requiredCount).toBeNull()
    expect(plan.selection.valid).toBe(true)
    expect(plan.selection.featureCodes).toEqual([])
    expect(plan.catalog.items.some(entry => entry.featureCode === 'CFDI')).toBe(false)
  })

  it('does not accept overlapping fixed offers as a valid selection', () => {
    const result = previewHybridOffer({
      offer: { schemaVersion: 1, kind: 'FEATURES', featureCodes: ['CFDI'], terms },
      scenario: { grantedFeatureCodes: ['CFDI'] },
    })
    expect(result.selection.valid).toBe(false)
    expect(result.selection.issues.map(issue => issue.code)).toContain('ALREADY_INCLUDED')
  })

  it('keeps a canonical hash and rejects an obsolete definition', () => {
    const first = previewHybridOffer({ offer: choice() })
    expect(previewHybridOffer({ offer: { ...choice(), eligibleFeatureCodes: [...codes].reverse() } }).definitionHash).toBe(
      first.definitionHash,
    )
    expect(previewHybridOffer({ offer: choice(3, 251) }).definitionHash).not.toBe(first.definitionHash)
    expect(() => previewHybridOffer({ offer: choice(2), expectedDefinitionHash: first.definitionHash })).toThrow(
      expect.objectContaining({ statusCode: 409, code: 'HYBRID_OFFER_STALE' }),
    )
  })

  it.each([0, -1, 9.99, 1.005, NaN, Infinity, 100_001, '250'])('rejects invalid prices without rounding them: %s', price => {
    expect(() => previewHybridOffer({ offer: { ...choice(), terms: { ...terms, price } } })).toThrow()
  })

  it('requires an explicit renewal and rejects unsupported mechanics, revisions, and fields', () => {
    for (const offer of [
      { ...choice(), kind: 'CUSTOM_CAMPAIGN' },
      { ...choice(), schemaVersion: 2 },
      { ...choice(), terms: { ...terms, renewal: undefined } },
      { ...choice(), terms: { ...terms, promotionCycles: null } },
      { ...choice(), terms: { ...terms, interval: 'ANNUAL' } },
      { ...choice(), terms: { ...terms, taxIncluded: false } },
      { ...choice(), discount: 0.5 },
      { ...choice(), eligibleFeatureCodes: ['CFDI', 'CFDI'] },
      { ...choice(), choiceCount: 5 },
    ])
      expect(() => previewHybridOffer({ offer })).toThrow()
    expect(previewHybridOffer({ offer: { ...choice(), terms: { ...terms, renewal: { kind: 'END' } } } }).terms.renewal).toEqual({
      kind: 'END',
    })
    expect(
      previewHybridOffer({ offer: { ...choice(), terms: { ...terms, promotionCycles: null, renewal: { kind: 'SAME_PRICE' } } } }).terms
        .renewal,
    ).toEqual({ kind: 'SAME_PRICE' })
  })
})

// Spec §4.2 rule 1: a single function publishes without its dependency (the quote checks it, with dates, over the whole
// purchase); a bundle and a choice still carry theirs inside the offer.
describe('publishing an offer whose function depends on another', () => {
  const features = (featureCodes: string[]) => ({ schemaVersion: 1, kind: 'FEATURES', featureCodes, terms })
  it('a single dependent function publishes alone, with the same hash as its preview', () => {
    for (const code of ['AUTO_REORDER', 'UPSELL_AI']) {
      const compiled = compileHybridPublication(features([code]))
      expect(compiled.includedFeatureCodes).toEqual([code])
      expect(compiled.definitionHash).toBe(previewHybridOffer({ offer: features([code]) }).definitionHash)
    }
  })
  it('a bundle without its dependency is still rejected; with it, it publishes', () => {
    expect(() => compileHybridPublication(features(['AUTO_REORDER', 'UPSELL']))).toThrow(
      expect.objectContaining({ code: 'HYBRID_OFFER_COMPOSITION' }),
    )
    expect(compileHybridPublication(features(['AUTO_REORDER', 'INVENTORY_TRACKING'])).includedFeatureCodes).toEqual([
      'AUTO_REORDER',
      'INVENTORY_TRACKING',
    ])
  })
  it('a choice still needs the dependency among its eligible functions', () => {
    expect(() => compileHybridPublication({ ...choice(1), eligibleFeatureCodes: ['AUTO_REORDER', 'CFDI'] })).toThrow(
      expect.objectContaining({ code: 'HYBRID_OFFER_COMPOSITION' }),
    )
  })
})

// Planes libres (A5): la publicación de un plan por su id (v2), mensual o anual, al lado de las clásicas, que no cambian ni de forma
// ni de hash.
describe('Planes libres A5 · publicación de un plan por su id', () => {
  const terminosDePrueba = (price: number, interval: 'MONTHLY' | 'YEARLY') => ({
    currency: 'MXN',
    interval,
    price,
    taxIncluded: true,
    promotionCycles: null,
    renewal: { kind: 'SAME_PRICE' },
  })
  const repartoConBasico = {
    ...funcionesClasicas(REPARTO_V1),
    porPlan: { ...REPARTO_V1, BASICO_2: ['CFDI', 'LOYALTY_PROGRAM', 'RESERVATIONS'] },
  }

  it('compila una publicación del plan BASICO_2 anual', () => {
    // $4,990 al año (12 meses de $499 con dos de regalo): pesos, como todo precio de una publicación.
    const pub = compileHybridPublication(
      { schemaVersion: 1, kind: 'PLAN', planId: 'BASICO_2', usuarios: 3, terms: terminosDePrueba(4990, 'YEARLY') },
      repartoConBasico,
    )
    expect(pub.includedFeatureCodes).toEqual(repartoConBasico.porPlan.BASICO_2)
    expect(productKeyOf(pub.definition)).toBe('PLAN:BASICO_2:YEARLY')
    expect(pub.definition).toEqual({
      schemaVersion: 1,
      kind: 'PLAN',
      planId: 'BASICO_2',
      usuarios: 3,
      terms: terminosDePrueba(4990, 'YEARLY'),
    })
  })

  it('las funciones de un plan por su id salen de SU lista, aunque se llame como un plan clásico (nunca del reparto vigente)', () => {
    const conPro = { ...funcionesClasicas(REPARTO_V1), porPlan: { ...REPARTO_V1, PRO: ['CFDI'] } }
    const pub = compileHybridPublication(
      { schemaVersion: 1, kind: 'PLAN', planId: 'PRO', usuarios: null, terms: terminosDePrueba(999, 'MONTHLY') },
      conPro,
    )
    expect(pub.includedFeatureCodes).toEqual(['CFDI'])
  })

  it('🔴 un plan que la versión no trae truena en voz alta (nunca una lista vacía)', () => {
    const def = { schemaVersion: 1, kind: 'PLAN', planId: 'BASICO_9', terms: terminosDePrueba(499, 'MONTHLY') }
    expect(() => compileHybridPublication(def, repartoConBasico)).toThrow(expect.objectContaining({ code: 'HYBRID_OFFER_PLAN_UNKNOWN' }))
    // Sin las listas de una versión (sólo un reparto) tampoco se adivina.
    expect(() => compileHybridPublication({ ...def, planId: 'BASICO_2' })).toThrow(
      expect.objectContaining({ code: 'HYBRID_OFFER_PLAN_UNKNOWN' }),
    )
  })

  it('una publicación guardada de hoy conserva su definitionHash', () => {
    // Capturada con el código de antes de A5: la definición de la lista mensual de Pro, tal como la guarda la base.
    const guardada =
      '{"schemaVersion":1,"terms":{"currency":"MXN","interval":"MONTHLY","price":926.84,"taxIncluded":true,"promotionCycles":null,"renewal":{"kind":"SAME_PRICE"}},"kind":"PLAN","planTier":"PRO"}'
    const pub = compileHybridPublication(JSON.parse(guardada))
    expect(JSON.stringify(pub.definition)).toBe(guardada)
    expect(hybridHash(pub.definition)).toBe('2311f8d81240c07f882da909898759be257cd4a1ffe598604f0496df62e48d86')
    // El hash de la publicación es el de hoy: la misma oferta, byte a byte, con el catálogo y las dependencias del momento.
    const deHoy = createHash('sha256')
      .update(JSON.stringify({ offer: JSON.parse(guardada), catalog: FEATURE_CATALOG, dependencies: HYBRID_DEPENDENCIES }))
      .digest('hex')
    expect(pub.definitionHash).toBe(deHoy)
    expect(pub.includedFeatureCodes).toEqual(compileHybridPublication(JSON.parse(guardada), REPARTO_V1).includedFeatureCodes)
  })

  it.each([
    ['planTier y planId a la vez', { planTier: 'PRO', planId: 'PRO' }],
    ['ni planTier ni planId', {}],
    ['usuarios con planTier', { planTier: 'PRO', usuarios: 3 }],
    ['el id reservado BASICO', { planId: 'BASICO' }],
    ['el id reservado NONE (Codex código r2 #5)', { planId: 'NONE' }],
    ['un id en minúsculas', { planId: 'basico_2' }],
    ['un id de 25 caracteres', { planId: 'A'.repeat(25) }],
    ['usuarios en cero', { planId: 'BASICO_2', usuarios: 0 }],
  ])('rechaza un plan con %s', (_caso, campos) => {
    expect(
      hybridOfferDefinition.safeParse({ schemaVersion: 1, kind: 'PLAN', ...campos, terms: terminosDePrueba(499, 'MONTHLY') }).success,
    ).toBe(false)
  })

  it('anual sólo para un plan por su id: un paquete, una elección y el plan clásico (el editor de campañas) siguen siendo mensuales', () => {
    expect(() => previewHybridOffer({ offer: { ...choice(), terms: { ...terms, interval: 'YEARLY' } } })).toThrow()
    expect(() =>
      compileHybridPublication({ schemaVersion: 1, kind: 'FEATURES', featureCodes: ['CFDI'], terms: { ...terms, interval: 'YEARLY' } }),
    ).toThrow()
    expect(
      hybridOfferDefinition.safeParse({ schemaVersion: 1, kind: 'PLAN', planTier: 'PRO', terms: terminosDePrueba(9990, 'YEARLY') }).success,
    ).toBe(false)
    expect(
      hybridOfferDefinition.safeParse({ schemaVersion: 1, kind: 'PLAN', planId: 'PRO', terms: terminosDePrueba(9990, 'YEARLY') }).success,
    ).toBe(true)
  })

  it('Planes libres A6: un plan por año se vende al mismo precio, sin ciclos de promoción (las fases de un horario son por mes)', () => {
    const anual = (terms: object) =>
      hybridOfferDefinition.safeParse({ schemaVersion: 1, kind: 'PLAN', planId: 'BASICO_2', usuarios: 3, terms }).success
    expect(anual(terminosDePrueba(4990, 'YEARLY'))).toBe(true)
    expect(anual({ ...terminosDePrueba(4990, 'YEARLY'), promotionCycles: 2, renewal: { kind: 'REPRICE', price: 5990 } })).toBe(false)
    expect(anual({ ...terminosDePrueba(4990, 'YEARLY'), renewal: { kind: 'REPRICE', price: 5990 } })).toBe(false)
    // Por mes sigue como hoy.
    expect(
      hybridOfferDefinition.safeParse({
        schemaVersion: 1,
        kind: 'PLAN',
        planId: 'BASICO_2',
        usuarios: 3,
        terms: { ...terminosDePrueba(499, 'MONTHLY'), promotionCycles: 2, renewal: { kind: 'REPRICE', price: 599 } },
      }).success,
    ).toBe(true)
  })
})
