import { buildHybridQuote, unusedPaidCredit } from '@/services/launchCampaigns/hybridQuote'
import { compileHybridPublication } from '@/services/launchCampaigns/hybridOffer.service'
import { hybridOfferDefinition } from '@/services/launchCampaigns/hybridOffer.schema'
import { hybridHash } from '@/services/launchCampaigns/hybridProvider'
import { funcionesClasicas, REPARTOS_V1, REPARTO_V1, type Repartos } from '@/services/access/repartoDePlanes'

const terms = {
  currency: 'MXN',
  interval: 'MONTHLY',
  price: 379.5,
  taxIncluded: true,
  promotionCycles: 4,
  renewal: { kind: 'REPRICE', price: 529 },
} as const
const publication = (id: string, offer: object) => ({ id, name: id, ...compileHybridPublication({ schemaVersion: 1, terms, ...offer }) })
const bundle = publication('bundle', {
  kind: 'CHOICE_BUNDLE',
  choiceCount: 2,
  eligibleFeatureCodes: ['CFDI', 'LOYALTY_PROGRAM', 'PROMOTIONS', 'TABLE_SERVICE'],
})
const pro = publication('pro', { kind: 'PLAN', planTier: 'PRO' })
const input = (lines: any[], existing: any[] = [], repartos: Repartos = REPARTOS_V1) => ({
  lines,
  existing,
  retainedFeatureCodes: [] as string[],
  dropFeatureCodes: [] as string[],
  repartos,
})

describe('immutable hybrid quote composition', () => {
  it('prices a configurable bundle as one published unit and keeps its exact renewal', () => {
    const quote = buildHybridQuote(input([{ publication: bundle, selectedFeatureCodes: ['CFDI', 'LOYALTY_PROGRAM'] }]))
    expect(quote.total).toBe('379.50')
    expect(quote.lines[0]).toMatchObject({ featureCodes: ['CFDI', 'LOYALTY_PROGRAM'], terms: { price: 379.5, renewal: { price: 529 } } })
    expect(quote.lines[0]).not.toHaveProperty('pricePerFeature')
  })
  it.each([[], ['CFDI'], ['CFDI', 'CFDI'], ['CFDI', 'CHATBOT'], ['CFDI', 'LOYALTY_PROGRAM', 'PROMOTIONS']].map(choices => ({ choices })))(
    'rejects invalid choices $choices',
    ({ choices }) => {
      expect(() => buildHybridQuote(input([{ publication: bundle, selectedFeatureCodes: choices }]))).toThrow()
    },
  )
  it('allows a plan and a paid extra it does not include', () => {
    const cfdi = publication('cfdi', { kind: 'FEATURES', featureCodes: ['CFDI'] })
    expect(buildHybridQuote(input([{ publication: pro }, { publication: cfdi }])).total).toBe('759.00')
  })
  it('rejects overlap between a plan and another line regardless of order', () => {
    for (const lines of [
      [{ publication: pro }, { publication: bundle, selectedFeatureCodes: ['CFDI', 'LOYALTY_PROGRAM'] }],
      [{ publication: bundle, selectedFeatureCodes: ['CFDI', 'LOYALTY_PROGRAM'] }, { publication: pro }],
    ]) {
      expect(() => buildHybridQuote(input(lines))).toThrow(/incluida|repetida/i)
    }
  })
  it('names the repeated capability as the customer knows it, never by its internal code', () => {
    const loyalty = publication('loyalty', { kind: 'FEATURES', featureCodes: ['LOYALTY_PROGRAM'] })
    const lines = [{ publication: bundle, selectedFeatureCodes: ['CFDI', 'LOYALTY_PROGRAM'] }, { publication: loyalty }]
    expect(() => buildHybridQuote(input(lines))).toThrow('Programa de lealtad ya está incluida; no se cobra otra vez.')
  })
  it('does not charge for a capability retained from another paid origin', () => {
    expect(() =>
      buildHybridQuote({
        ...input([{ publication: bundle, selectedFeatureCodes: ['CFDI', 'LOYALTY_PROGRAM'] }]),
        retainedFeatureCodes: ['CFDI'],
      }),
    ).toThrow(/incluida/i)
  })
  it('requires replacing the whole partly absorbed bundle without silently losing its remainder', () => {
    const existing = [{ subscriptionId: 'sub_old', featureCodes: ['LOYALTY_PROGRAM', 'CFDI'] }]
    expect(() => buildHybridQuote(input([{ publication: pro }], existing))).toThrow(/CFDI/)
    const cfdi = publication('cfdi', { kind: 'FEATURES', featureCodes: ['CFDI'] })
    expect(buildHybridQuote(input([{ publication: pro }, { publication: cfdi }], existing)).replaces).toEqual(['sub_old'])
    expect(buildHybridQuote({ ...input([{ publication: pro }], existing), dropFeatureCodes: ['CFDI'] }).droppedFeatureCodes).toEqual([
      'CFDI',
    ])
  })
  it('rejects two base plans, duplicate products and an oversized cart', () => {
    expect(() => buildHybridQuote(input([{ publication: pro }, { publication: pro }]))).toThrow()
    expect(() => buildHybridQuote(input(Array.from({ length: 9 }, () => ({ publication: pro }))))).toThrow()
  })
  // Spec §4.2 rule 2: the dependency is checked once, with dates, over the whole purchase (retained + every line).
  it('leaves a missing dependency to the whole-purchase check instead of rejecting the line alone', () => {
    const inventory = publication('inventory', {
      kind: 'CHOICE_BUNDLE',
      choiceCount: 2,
      eligibleFeatureCodes: ['AUTO_REORDER', 'INVENTORY_TRACKING', 'CFDI'],
    })
    expect(buildHybridQuote(input([{ publication: inventory, selectedFeatureCodes: ['AUTO_REORDER', 'CFDI'] }])).featureCodes).toEqual([
      'AUTO_REORDER',
      'CFDI',
    ])
    // Every other selection rule still applies to the line.
    expect(() => buildHybridQuote(input([{ publication: inventory, selectedFeatureCodes: ['AUTO_REORDER'] }]))).toThrow(/exactamente/)
  })
  it('uses frozen plan inclusions, even if a future catalog changes', () => {
    expect(buildHybridQuote(input([{ publication: { ...pro, includedFeatureCodes: ['LOYALTY_PROGRAM'] } }])).featureCodes).toEqual([
      'LOYALTY_PROGRAM',
    ])
  })
})

// Planes editables F2, Task 12a: «ya tiene» sólo frena renglones SUELTOS; y un suelto nunca se cobra si el plan entrante ya lo
// trae, por su composición o por la vigente de su plan.
describe('Task 12a · lo que se compra con la vigente', () => {
  // v3: CFDI entra a Pro (la composición congelada de la campaña Pro no la trae).
  const V3: Repartos = {
    vigente: 3,
    versiones: [
      { numero: 1, publicadaEn: null, ...funcionesClasicas(REPARTO_V1) },
      {
        numero: 3,
        publicadaEn: new Date(),
        ...funcionesClasicas({ FREE: ['RESERVATIONS'], PRO: [...REPARTO_V1.PRO, 'CFDI'], PREMIUM: REPARTO_V1.PREMIUM }),
      },
    ],
  }
  const cfdi = publication('cfdi', { kind: 'FEATURES', featureCodes: ['CFDI'] })

  it('🔴 una línea de plan nunca se frena por lo que el negocio ya tiene (Gratis con RESERVATIONS por la vigente compra Pro)', () => {
    expect(pro.includedFeatureCodes).toContain('RESERVATIONS')
    const quote = buildHybridQuote({ ...input([{ publication: pro }], [], V3), retainedFeatureCodes: ['RESERVATIONS'] })
    expect(quote.lines[0]).toMatchObject({ planTier: 'PRO' })
    expect(quote.lines[0].featureCodes).toEqual(pro.includedFeatureCodes)
  })

  it('🔴 Pro (sin CFDI en su composición, con CFDI en la vigente) y CFDI suelta, en los dos órdenes → nunca se cobra CFDI suelta', () => {
    expect(pro.includedFeatureCodes).not.toContain('CFDI')
    for (const lines of [
      [{ publication: pro }, { publication: cfdi }],
      [{ publication: cfdi }, { publication: pro }],
    ])
      expect(() => buildHybridQuote(input(lines, [], V3))).toThrow(/incluida/i)
    // Con la v1 (Pro sin CFDI) es un extra legítimo.
    expect(buildHybridQuote(input([{ publication: pro }, { publication: cfdi }])).total).toBe('759.00')
  })

  it('un renglón suelto sigue frenado por lo que el negocio ya tiene', () => {
    const reservations = publication('res', { kind: 'FEATURES', featureCodes: ['RESERVATIONS'] })
    expect(() => buildHybridQuote({ ...input([{ publication: reservations }], [], V3), retainedFeatureCodes: ['RESERVATIONS'] })).toThrow(
      /incluida/i,
    )
  })
})

describe('credit for actually funded unused coverage', () => {
  const source = { paid: '379.50', refunded: '0', alreadyCredited: '0', start: 1000, end: 31000, effectiveAt: 16000 }
  it('calculates in pesos, to the cent, over the actual paid interval', () => expect(unusedPaidCredit(source)).toBe('189.75'))
  it('never credits unpaid, refunded, previously credited or expired value', () => {
    expect(unusedPaidCredit({ ...source, paid: '0' })).toBe('0.00')
    expect(unusedPaidCredit({ ...source, refunded: '379.50' })).toBe('0.00')
    expect(unusedPaidCredit({ ...source, alreadyCredited: '100' })).toBe('89.75')
    expect(unusedPaidCredit({ ...source, effectiveAt: 32000 })).toBe('0.00')
  })
  it('caps credit before the period starts and rounds down instead of minting money', () => {
    expect(unusedPaidCredit({ ...source, effectiveAt: 0 })).toBe('379.50')
    expect(unusedPaidCredit({ ...source, paid: '1', start: 0, end: 3, effectiveAt: 1 })).toBe('0.66')
  })
  it('rejects invalid coverage and negative money', () => {
    expect(() => unusedPaidCredit({ ...source, end: source.start })).toThrow()
    expect(() => unusedPaidCredit({ ...source, paid: '-1' })).toThrow()
  })
})

// Planes libres (A5): una línea de un plan v2 lleva su id y su intervalo; una línea clásica se serializa igual que antes, así una
// cotización abierta antes del deploy conserva su hash al aceptarse (`hybridPurchase.service.ts`, aceptación).
describe('Planes libres A5 · líneas de un plan por su id', () => {
  const terminos = (price: number, interval: 'MONTHLY' | 'YEARLY') => ({
    currency: 'MXN',
    interval,
    price,
    taxIncluded: true,
    promotionCycles: null,
    renewal: { kind: 'SAME_PRICE' },
  })
  const funciones = { ...funcionesClasicas(REPARTO_V1), porPlan: { ...REPARTO_V1, BASICO_2: ['CFDI', 'RESERVATIONS'] } }
  const v2 = (id: string, interval: 'MONTHLY' | 'YEARLY') => ({
    id,
    name: id,
    ...compileHybridPublication(
      { schemaVersion: 1, kind: 'PLAN', planId: 'BASICO_2', usuarios: 3, terms: terminos(4990, interval) },
      funciones,
    ),
  })

  it('una cotización clásica guardada por el código de hoy se acepta con el código nuevo (mismo hash)', () => {
    // Capturada con el código de antes de A5 (composición fija, sin depender del catálogo): Pro + CFDI suelta.
    const guardada =
      '{"schemaVersion":1,"currency":"MXN","interval":"MONTHLY","taxIncluded":true,"total":"1306.34","lines":[{"publicationId":"pub_pro","name":"Plan Pro","definitionHash":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","kind":"PLAN","planTier":"PRO","featureCodes":["CHATBOT","LOYALTY_PROGRAM","RESERVATIONS"],"terms":{"currency":"MXN","interval":"MONTHLY","price":926.84,"taxIncluded":true,"promotionCycles":null,"renewal":{"kind":"SAME_PRICE"}}},{"publicationId":"pub_cfdi","name":"Facturación","definitionHash":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","kind":"FEATURES","planTier":null,"featureCodes":["CFDI"],"terms":{"currency":"MXN","interval":"MONTHLY","price":379.5,"taxIncluded":true,"promotionCycles":4,"renewal":{"kind":"REPRICE","price":529}}}],"featureCodes":["CFDI","CHATBOT","LOYALTY_PROGRAM","RESERVATIONS"],"replaces":[],"droppedFeatureCodes":[]}'
    const proTerms = terminos(926.84, 'MONTHLY')
    const quote = buildHybridQuote(
      input([
        {
          publication: {
            id: 'pub_pro',
            name: 'Plan Pro',
            definitionHash: 'a'.repeat(64),
            definition: hybridOfferDefinition.parse({ schemaVersion: 1, kind: 'PLAN', planTier: 'PRO', terms: proTerms }),
            includedFeatureCodes: ['RESERVATIONS', 'CHATBOT', 'LOYALTY_PROGRAM'],
          },
        },
        {
          publication: {
            id: 'pub_cfdi',
            name: 'Facturación',
            definitionHash: 'b'.repeat(64),
            definition: hybridOfferDefinition.parse({ schemaVersion: 1, kind: 'FEATURES', featureCodes: ['CFDI'], terms }),
            includedFeatureCodes: ['CFDI'],
          },
        },
      ]),
    )
    expect(JSON.stringify(quote)).toBe(guardada)
    expect(hybridHash(quote)).toBe('3d04fb374d2056b7b5231e80f0f6ef8d325695dfe5ad81510f59dad710637e22')
    expect(quote.lines[0]).not.toHaveProperty('planId')
    expect(quote.lines[0]).not.toHaveProperty('interval')
  })

  it('una línea de un plan v2 lleva su id y su intervalo, y la cotización dice el intervalo de la compra', () => {
    const quote = buildHybridQuote(input([{ publication: v2('basico_anual', 'YEARLY') }]))
    expect(quote.interval).toBe('YEARLY')
    expect(quote.total).toBe('4990.00')
    expect(quote.lines[0]).toMatchObject({ kind: 'PLAN', planId: 'BASICO_2', interval: 'YEARLY', featureCodes: ['CFDI', 'RESERVATIONS'] })
  })

  it('rechaza un carrito con mensual y anual', () => {
    const cfdi = publication('cfdi', { kind: 'FEATURES', featureCodes: ['CFDI'] })
    for (const lines of [
      [{ publication: v2('basico_anual', 'YEARLY') }, { publication: cfdi }],
      [{ publication: cfdi }, { publication: v2('basico_anual', 'YEARLY') }],
    ])
      expect(() => buildHybridQuote(input(lines))).toThrow(expect.objectContaining({ statusCode: 409, code: 'HYBRID_MIXED_INTERVALS' }))
  })

  it('una línea de un plan v2 es línea de plan: no se frena por lo que el negocio ya tiene, y frena la suelta que ya trae', () => {
    const quote = buildHybridQuote({ ...input([{ publication: v2('basico', 'MONTHLY') }]), retainedFeatureCodes: ['RESERVATIONS'] })
    expect(quote.lines[0].featureCodes).toEqual(['CFDI', 'RESERVATIONS'])
    const cfdi = publication('cfdi', { kind: 'FEATURES', featureCodes: ['CFDI'] })
    expect(() => buildHybridQuote(input([{ publication: v2('basico', 'MONTHLY') }, { publication: cfdi }]))).toThrow(/incluida/i)
    // Y nunca dos planes, aunque uno sea v2.
    expect(() => buildHybridQuote(input([{ publication: pro }, { publication: v2('basico', 'MONTHLY') }]))).toThrow(/un plan base/)
  })
})
