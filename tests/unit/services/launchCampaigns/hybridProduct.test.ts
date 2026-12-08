import type { Prisma } from '@prisma/client'
import {
  BASIC_PLAN_KEY,
  identidadDeLaListaDelPlan,
  llaveDeLaListaDelPlan,
  lockProducts,
  productKeyOf,
  productKeySql,
  promotionWindow,
} from '@/services/launchCampaigns/hybridProduct'
import { hybridOfferDefinition, type HybridOfferDefinition } from '@/services/launchCampaigns/hybridOffer.schema'
import { hybridHash } from '@/services/launchCampaigns/hybridProvider'

const terms = {
  currency: 'MXN',
  interval: 'MONTHLY',
  price: 199,
  taxIncluded: true,
  promotionCycles: null,
  renewal: { kind: 'SAME_PRICE' },
} as const

describe('productKeyOf', () => {
  it('names the single product an offer prices, and nothing for bundles or choices', () => {
    expect(productKeyOf({ schemaVersion: 1, kind: 'PLAN', planTier: 'PREMIUM', terms })).toBe('PLAN:PREMIUM')
    expect(productKeyOf({ schemaVersion: 1, kind: 'FEATURES', featureCodes: ['CFDI'], terms })).toBe('FEATURE:CFDI')
    expect(productKeyOf({ schemaVersion: 1, kind: 'FEATURES', featureCodes: ['CFDI', 'RESERVATIONS'], terms })).toBeNull()
    const choice: HybridOfferDefinition = { schemaVersion: 1, kind: 'CHOICE_BUNDLE', eligibleFeatureCodes: ['CFDI'], choiceCount: 1, terms }
    expect(productKeyOf(choice)).toBeNull()
  })
})

describe('Plan Básico marker', () => {
  it('names PLAN:BASICO for a FEATURES offer with basicPlan, however many functions it has', () => {
    expect(BASIC_PLAN_KEY).toBe('PLAN:BASICO')
    expect(productKeyOf({ schemaVersion: 1, kind: 'FEATURES', featureCodes: ['CFDI', 'RESERVATIONS'], basicPlan: true, terms })).toBe(
      'PLAN:BASICO',
    )
    expect(productKeyOf({ schemaVersion: 1, kind: 'FEATURES', featureCodes: ['CFDI'], basicPlan: true, terms })).toBe('PLAN:BASICO')
  })

  it('its SQL twin knows the marker too', () => {
    const text = productKeySql('p').sql
    expect(text).toContain("'basicPlan'")
    expect(text).toContain('PLAN:BASICO')
  })

  it('accepts seatCap 1-500 or null only with basicPlan', () => {
    const base = { schemaVersion: 1, kind: 'FEATURES', featureCodes: ['CFDI'], terms }
    expect(hybridOfferDefinition.safeParse({ ...base, basicPlan: true, seatCap: 3 }).success).toBe(true)
    expect(hybridOfferDefinition.safeParse({ ...base, basicPlan: true, seatCap: null }).success).toBe(true)
    expect(hybridOfferDefinition.safeParse({ ...base, basicPlan: true, seatCap: 0 }).success).toBe(false)
    expect(hybridOfferDefinition.safeParse({ ...base, basicPlan: true, seatCap: 501 }).success).toBe(false)
    expect(hybridOfferDefinition.safeParse({ ...base, basicPlan: true, seatCap: 1.5 }).success).toBe(false)
    const orphan = hybridOfferDefinition.safeParse({ ...base, seatCap: 3 })
    expect(orphan.success).toBe(false)
    expect(JSON.stringify((orphan as { error: unknown }).error)).toContain('El tope de usuarios sólo aplica al Plan Básico')
  })

  it('a definition without the new fields keeps its hash', () => {
    const today = { schemaVersion: 1, kind: 'FEATURES', featureCodes: ['CFDI', 'RESERVATIONS'], terms }
    const parsed = hybridOfferDefinition.parse({ ...today, terms: { ...terms, price: 199 } })
    expect(hybridHash(parsed)).toBe('de8b32928f546743138ed9fc7f17d1c84e8c7a9d8befd83a8112e2bd20cb3a88')
  })
})

describe('lockProducts', () => {
  it('takes one parameterized transaction lock per product, deduplicated and in sorted order', async () => {
    const executeRaw = jest.fn(async () => 1)
    await lockProducts({ $executeRaw: executeRaw } as unknown as Prisma.TransactionClient, [
      'PLAN:PRO',
      'FEATURE:B',
      'PLAN:PRO',
      'FEATURE:A',
    ])
    const calls = executeRaw.mock.calls as unknown as [TemplateStringsArray, string][]
    expect(calls.map(([, key]) => key)).toEqual(['precio:FEATURE:A', 'precio:FEATURE:B', 'precio:PLAN:PRO'])
    // The key is a bound value, never text spliced into the SQL.
    expect(calls[0][0].join('$1')).toBe('SELECT pg_advisory_xact_lock(hashtext($1))')
  })
})

describe('promotionWindow', () => {
  it('a PROMOTION has its window and capacity; a LIST has neither', () => {
    const endsAt = new Date('2026-10-31T00:00:00Z')
    expect(promotionWindow({ purpose: 'PROMOTION', endsAt, capacity: 5 })).toEqual({ endsAt, capacity: 5 })
    expect(promotionWindow({ purpose: 'LIST', endsAt: null, capacity: null })).toBeNull()
  })
})

// Planes libres (A5): dos listas por plan (mensual y anual), y cada una con su llave, su código y su dirección.
describe('Planes libres A5 · llave e identidad de la lista de un plan', () => {
  const anual = { ...terms, interval: 'YEARLY' } as const

  it('la llave es PLAN:<id> o PLAN:<id>:YEARLY; la mensual de Pro por su id es la misma lista de hoy', () => {
    expect(productKeyOf({ schemaVersion: 1, kind: 'PLAN', planId: 'BASICO_2', usuarios: 3, terms })).toBe('PLAN:BASICO_2')
    expect(productKeyOf({ schemaVersion: 1, kind: 'PLAN', planId: 'BASICO_2', usuarios: 3, terms: anual })).toBe('PLAN:BASICO_2:YEARLY')
    expect(productKeyOf({ schemaVersion: 1, kind: 'PLAN', planId: 'PRO', usuarios: null, terms })).toBe('PLAN:PRO')
    expect(productKeyOf({ schemaVersion: 1, kind: 'PLAN', planId: 'PREMIUM', usuarios: null, terms: anual })).toBe('PLAN:PREMIUM:YEARLY')
    for (const [planId, interval] of [
      ['BASICO_2', 'MONTHLY'],
      ['BASICO_2', 'YEARLY'],
      ['PRO', 'YEARLY'],
    ] as const)
      expect(llaveDeLaListaDelPlan(planId, interval)).toBe(
        productKeyOf({ schemaVersion: 1, kind: 'PLAN', planId, terms: { ...terms, interval } }),
      )
  })

  it('su gemelo en SQL lee el id del plan y el intervalo (la paridad en Postgres la prueba la integración de A6)', () => {
    const text = productKeySql('p').sql
    expect(text).toContain("'planId'")
    expect(text).toContain('COALESCE')
    expect(text).toContain("'YEARLY'")
    expect(text).toContain(':YEARLY')
  })

  it('las listas mensual y anual de BASICO_2, PRO y PREMIUM nacen con code y slug distintos (6 filas, Postgres en la integración de A6)', () => {
    const seis = (['BASICO_2', 'PRO', 'PREMIUM'] as const).flatMap(id =>
      (['MONTHLY', 'YEARLY'] as const).map(i => identidadDeLaListaDelPlan(id, i)),
    )
    expect(new Set(seis.map(l => l.key)).size).toBe(6)
    expect(new Set(seis.map(l => l.code)).size).toBe(6)
    expect(new Set(seis.map(l => l.slug)).size).toBe(6)
    // La mensual de Pro y de Premium es la lista de hoy: el mismo código y la misma dirección.
    expect(identidadDeLaListaDelPlan('PRO', 'MONTHLY')).toEqual({ key: 'PLAN:PRO', code: 'L_PLAN_PRO', slug: 'lista-plan-pro' })
    expect(identidadDeLaListaDelPlan('PREMIUM', 'MONTHLY')).toEqual({
      key: 'PLAN:PREMIUM',
      code: 'L_PLAN_PREMIUM',
      slug: 'lista-plan-premium',
    })
  })

  it('🔴 la anual de un plan nunca choca con la mensual de otro cuyo id termina igual (PRO anual contra PRO_A mensual)', () => {
    const ids = ['PRO', 'PRO_A', 'PRO_ANUAL', 'ANUAL_PLAN_PRO', 'A'.repeat(24), `${'A'.repeat(22)}_A`]
    const todas = ids.flatMap(id => (['MONTHLY', 'YEARLY'] as const).map(i => identidadDeLaListaDelPlan(id, i)))
    expect(new Set(todas.map(l => l.code)).size).toBe(todas.length)
    expect(new Set(todas.map(l => l.slug)).size).toBe(todas.length)
    // Caben en las reglas de una campaña: código de 3 a 32, dirección en minúsculas con guiones.
    for (const l of todas) {
      expect(l.code).toMatch(/^[A-Z0-9][A-Z0-9_-]{2,31}$/)
      expect(l.slug).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
      expect(l.slug.length).toBeLessThanOrEqual(60)
    }
  })
})
