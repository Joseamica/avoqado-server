/**
 * C5 · «Estado del plan»: el árbol de «Tu plan» del panel (PlanRow.tsx) sobre un PlanState armado a mano, sin base. Lo que pasa con
 * la base de verdad (lo que lee getPlanState, Stripe que no contesta, el puesto, la oferta de pausa) está en
 * `tests/integration/support/data/planStatus.integration.test.ts`.
 */
// El bot lee los nombres por el servicio del panel (B4); aquí ese servicio pasa por el de los avisos, también fingido
/** Lo que la misma lectura trae de la suscripción de Stripe (`null` sin suscripción o si Stripe no contestó). */
let mockSuscripcion: { sinTarjeta: boolean } | null = null
jest.mock('@/services/dashboard/planState.service', () => ({
  getPlanState: jest.fn(),
  // El estado es el de `getPlanState` (así lo promete el servicio), y aparte la suscripción.
  getPlanStateYSuscripcion: async (...a: unknown[]) => ({
    planState: await jest.requireMock('@/services/dashboard/planState.service').getPlanState(...a),
    suscripcion: mockSuscripcion,
  }),
  nombresDeLosPlanesDeTuPlan: () => jest.requireMock('@/services/billing/nombresDeLosPlanes').nombresDeLosPlanes(),
  // Ola r6 (F): la puerta real (el interruptor Y una v2 vigente) se prueba en planState.service.test.ts; aquí, lo que conteste.
  planesLibresPrendidos: async () => jest.requireMock('@/services/billing/planesLibresListos').PLANES_LIBRES_LISTOS && mockConV2,
}))
jest.mock('@/services/billing/nombresDeLosPlanes', () => ({
  nombresDeLosPlanes: jest.fn().mockResolvedValue({ FREE: 'Gratis', PRO: 'Pro', PREMIUM: 'Premium' }),
}))

// Coherencia #4: el interruptor de planes libres (apagado como en develop, salvo donde la prueba lo prende).
let mockListos = false
/** Ola r6 (F): si la versión vigente del editor es una v2 (con la v1 o el respaldo, lo de hoy aunque el interruptor esté prendido). */
let mockConV2 = true
jest.mock('@/services/billing/planesLibresListos', () => ({
  ...jest.requireActual('@/services/billing/planesLibresListos'),
  get PLANES_LIBRES_LISTOS() {
    return mockListos
  },
}))

import { getPlanState, type PlanOrigin, type PlanState } from '@/services/dashboard/planState.service'
import { planStatus } from '@/services/support/data/capabilities/planStatus'
import { renderPlan, withoutPrice } from '@/services/support/data/planText'
import type { DataRequest, DataScope } from '@/services/support/data/catalog'
import { checkRendered, template } from '@/services/support/data/check'
import { SUPPORT_DATA_OMITTED } from '@/services/support/data/texts'

const scope: DataScope = {
  venueId: 'ckq7z1x2y0000abcd1234efgh',
  organizationId: 'org',
  venueName: 'Café de Prueba',
  timezone: 'America/Mexico_City',
  day: '2026-11-12',
  kycVerified: true,
  now: new Date('2026-11-12T20:32:00Z'), // jueves 12-nov, 14:32 en la CDMX
  rows: 5,
  openOrdersDays: 7,
  depositGroups: 2000,
  depositTimeoutMs: 3000,
}
const D = (d: string) => `${d}T18:00:00.000Z`
/** Un PlanState con todo lo demás en null (o false), `state: 'active'` y un origen clásico Pro. */
const base = (s: Partial<PlanState> = {}, o: Partial<PlanOrigin> = {}): PlanState => ({
  hasPlan: false,
  state: 'active',
  planTier: null,
  planName: null,
  interval: null,
  price: null,
  trialEndsAt: null,
  currentPeriodEnd: null,
  cancelAtPeriodEnd: false,
  suspendedAt: null,
  gracePeriodEndsAt: null,
  paymentMethod: null,
  stripeSubscriptionId: null,
  grandfathered: false,
  retentionOfferEligible: false,
  ...s,
  origin: {
    kind: 'CLASSIC',
    tier: 'PRO',
    price: null,
    interval: null,
    currentPeriodEnd: null,
    cancelAt: null,
    contractId: null,
    contractRevision: null,
    subscriptionId: null,
    paymentIssue: null,
    ...o,
  },
})
/** El texto, con el cotejo pasado: una plantilla que no lo pasa nunca sale. */
const text = (state: PlanState, at: DataScope = scope) => {
  const out = renderPlan(at, state)
  expect(checkRendered(out, at.timezone)).toBe(true)
  return out.text
}
const PLAN_LINE = 'Plan de Café de Prueba (corte 14:32): Pro.'

it.each([
  ['founder', base({ grandfathered: true }), 'Tu negocio es fundador: tienes todas las funciones sin costo.'],
  ['no plan', base({ state: 'none' }, { kind: 'NONE', tier: null }), 'Tu negocio está en el plan Gratis.'],
  [
    'suspended',
    base({ state: 'suspended' }),
    'Tu pago está pendiente y el acceso de pago está en pausa. Actualiza tu método de pago para recuperarlo.',
  ],
  [
    'past due with a date',
    base({ state: 'past_due', gracePeriodEndsAt: D('2026-11-16') }),
    'No pudimos cobrar tu plan. Actualiza tu método de pago antes del 16-nov-2026 para no perderlo.',
  ],
  ['past due without a date', base({ state: 'past_due' }), 'No pudimos cobrar tu plan. Actualiza tu método de pago para no perderlo.'],
  // hz:126035cb:D22: ya canceló debiendo; pedirle la tarjeta «para no perderlo» la contradice
  [
    'canceled while owing',
    base({ state: 'past_due', gracePeriodEndsAt: D('2026-11-16') }, { cancelAt: D('2026-12-02') }),
    'Cancelaste tu plan Pro y ya no intentaremos cobrarlo. Lo conservas hasta el 16-nov-2026; después pasas a Gratis.',
  ],
  [
    'canceled while owing, already suspended',
    base({ state: 'suspended', gracePeriodEndsAt: D('2026-11-01') }, { cancelAt: D('2026-12-02') }),
    'Cancelaste tu plan Pro y ya no intentaremos cobrarlo.',
  ],
  [
    'contract in dispute',
    base({ state: 'none' }, { kind: 'CONTRACT', paymentIssue: 'DISPUTE' }),
    'Un reembolso o una disputa afectó el pago de esta compra. Estamos revisando su acceso. Las funciones pagadas por otras compras se conservan.',
  ],
  [
    'courtesy with a date',
    base({}, { kind: 'COMP', currentPeriodEnd: D('2026-11-30') }),
    'Tu plan Pro es de cortesía hasta el 30-nov-2026.',
  ],
  ['courtesy without a date', base({}, { kind: 'COMP' }), 'Tu plan Pro es de cortesía.'],
  [
    'a contract that stops renewing',
    base({ state: 'none' }, { kind: 'CONTRACT', cancelAt: D('2026-12-03'), currentPeriodEnd: D('2026-12-03') }),
    'Tu plan Pro deja de renovarse el 3-dic-2026.',
  ],
  [
    'a classic plan that ends',
    base({}, { cancelAt: D('2026-12-03'), currentPeriodEnd: D('2026-12-03') }),
    'Tu plan Pro sigue activo hasta el 3-dic-2026; después pasas a Gratis.',
  ],
  ['a trial with a card', base({ state: 'trial' }, { currentPeriodEnd: D('2026-11-20') }), 'Tu primer cobro será el 20-nov-2026.'],
  ['renews', base({}, { currentPeriodEnd: D('2026-12-03') }), 'Se renueva el 3-dic-2026.'],
])('%s', (_name, state, sentence) => {
  const out = renderPlan(scope, state)
  // Si no termina así, el mensaje enseña el texto entero
  expect(out.text.endsWith(sentence) ? sentence : out.text).toBe(sentence)
  expect(checkRendered(out, scope.timezone)).toBe(true)
})

it('rows 3 to 8 start with the plan line; Premium says Premium; founder and Gratis start with the venue', () => {
  expect(renderPlan(scope, base({}, { currentPeriodEnd: D('2026-12-03') })).text).toBe(
    'Plan de Café de Prueba (corte 14:32): Pro. Se renueva el 3-dic-2026.',
  )
  expect(renderPlan(scope, base({}, { tier: 'PREMIUM' })).text).toBe('Plan de Café de Prueba (corte 14:32): Premium.') // Stripe no contestó: sin fecha (caso 21)
  expect(renderPlan(scope, base({ state: 'none' }, { kind: 'NONE', tier: null })).text).toBe(
    'Café de Prueba (corte 14:32): Tu negocio está en el plan Gratis.',
  )
  expect(text(base({ grandfathered: true }))).toBe(
    'Café de Prueba (corte 14:32): Tu negocio es fundador: tienes todas las funciones sin costo.',
  )
  expect(text(base({}, { kind: 'COMP', tier: 'PREMIUM', currentPeriodEnd: D('2026-11-30') }))).toBe(
    'Plan de Café de Prueba (corte 14:32): Premium. Tu plan Premium es de cortesía hasta el 30-nov-2026.',
  )
  expect(text(base({}, { tier: 'PREMIUM', cancelAt: D('2026-12-03'), currentPeriodEnd: D('2026-12-03') }))).toBe(
    'Plan de Café de Prueba (corte 14:32): Premium. Tu plan Premium sigue activo hasta el 3-dic-2026; después pasas a Gratis.',
  )
})

it('🔴 (hz:e5b93316:D3) con planes libres apagado, un plan clásico o un contrato v1 con la fecha ya pasada no dice «Se renueva el <fecha pasada>»', () => {
  // La renovación no se cobró o Stripe no contestó: mejor nada que una fecha que ya pasó (5-nov con el corte del 12-nov).
  expect(text(base({}, { currentPeriodEnd: D('2026-11-05') }))).toBe(PLAN_LINE)
  expect(text(base({ state: 'none' }, { kind: 'CONTRACT', currentPeriodEnd: D('2026-11-05') }))).toBe(PLAN_LINE)
  expect(text(base({ state: 'trial' }, { currentPeriodEnd: D('2026-11-05') }))).toBe(PLAN_LINE)
})

it('🔴 (hz:627e2d60:D8) con la sucursal suspendida nunca dice «Se renueva» ni «Tu primer cobro»: lo mismo que lee el dueño en el panel', () => {
  const suspendida = { sucursalSuspendida: true as const }
  const pagado = `${PLAN_LINE} Está pagado hasta el 3-dic-2026 y no se renovará mientras la sucursal esté suspendida.`
  const fecha = { currentPeriodEnd: D('2026-12-03') }
  // Los tres que salían por «Se renueva»: el plan clásico, un contrato de campaña y un plan nuevo pagado con tarjeta.
  expect(text(base(suspendida, fecha))).toBe(pagado)
  expect(text(base({ ...suspendida, state: 'none' }, { kind: 'CONTRACT', ...fecha }))).toBe(pagado)
  expect(text(base({ ...suspendida, state: 'none', planName: 'Pro' }, { kind: 'CONTRACT', planId: 'pro', ...fecha }))).toBe(pagado)
  expect(text(base({ ...suspendida, state: 'trial' }, { currentPeriodEnd: D('2026-11-20') }))).toBe(
    `${PLAN_LINE} Tu prueba termina el 20-nov-2026. Si para entonces la sucursal sigue suspendida, no se te cobrará y el plan terminará.`,
  )
  // Sin fecha segura, nada; y lo que ya no decía «Se renueva» no cambia.
  expect(text(base(suspendida, { currentPeriodEnd: D('2026-11-05') }))).toBe(PLAN_LINE)
  expect(text(base(suspendida, { cancelAt: D('2026-12-03'), ...fecha }))).toBe(text(base({}, { cancelAt: D('2026-12-03'), ...fecha })))
})

it('a trial never says «Se renueva», and a contract with state none never says «Gratis» (case 21)', () => {
  // La prueba con tarjeta y Stripe sin contestar: sin fecha, y nunca «Se renueva»
  expect(text(base({ state: 'trial' }))).toBe(PLAN_LINE)
  expect(text(base({ state: 'trial' }, { currentPeriodEnd: D('2026-11-20') }))).not.toContain('Se renueva')
  // Un contrato no deja fila de plan: su state es 'none' y aun así es un plan de pago
  for (const origin of [
    { kind: 'CONTRACT' as const },
    { kind: 'CONTRACT' as const, currentPeriodEnd: D('2026-12-03') },
    { kind: 'CONTRACT' as const, cancelAt: D('2026-12-03'), currentPeriodEnd: D('2026-12-03') },
  ])
    expect(text(base({ state: 'none' }, origin))).not.toMatch(/Gratis/)
  expect(text(base({ state: 'none' }, { kind: 'CONTRACT', currentPeriodEnd: D('2026-12-03') }))).toBe(
    `${PLAN_LINE} Se renueva el 3-dic-2026.`,
  )
  expect(text(base({ state: 'none' }, { kind: 'CONTRACT' }))).toBe(PLAN_LINE)
})

it('no price and no card: with origin.price, origin.discount (D5) and paymentMethod filled, none of their digits is in the text', () => {
  const money = {
    price: { base: 999, gross: 1158.84, currency: 'MXN' as const },
    paymentMethod: { brand: 'visa', last4: '4242', expMonth: 7, expYear: 2031 },
  }
  const discount = { gross: 699.3, percentOff: 30, duration: 'repeating' as const, endsAt: D('2027-01-15') }
  const digits = ['999', '1158', '1,158', '84', '699', '30', '4242', '2031', '2027', '15-ene']
  for (const [state, expected] of [
    [base(money, { price: money.price, discount, currentPeriodEnd: D('2026-12-03') }), `${PLAN_LINE} Se renueva el 3-dic-2026.`],
    [base(money, { price: money.price, discount: { ...discount, duration: 'forever', endsAt: null } }), PLAN_LINE],
    [
      base({ ...money, state: 'none' }, { kind: 'CONTRACT', price: money.price, currentPeriodEnd: D('2026-12-03') }),
      `${PLAN_LINE} Se renueva el 3-dic-2026.`,
    ],
  ] as const) {
    const shown = text(state)
    expect(shown).toBe(expected)
    expect(digits.filter(d => shown.includes(d))).toEqual([])
    expect(shown).not.toMatch(/\$|IVA|visa|tarjeta|descuento/i)
  }
})

it('a COMP origin with firstChargeAt (D3) says the same courtesy sentence: the field adds nothing to the text', () => {
  const courtesy = { kind: 'COMP' as const, currentPeriodEnd: D('2026-11-30') }
  expect(text(base({ state: 'trial' }, { ...courtesy, firstChargeAt: D('2026-11-30') }))).toBe(text(base({ state: 'trial' }, courtesy)))
  expect(text(base({ state: 'trial' }, { ...courtesy, firstChargeAt: D('2026-11-30') }))).toBe(
    `${PLAN_LINE} Tu plan Pro es de cortesía hasta el 30-nov-2026.`,
  )
})

it('the order of the panel: what blocks the plan is said before when it ends or renews', () => {
  const ends = { cancelAt: D('2026-12-03'), currentPeriodEnd: D('2026-12-03') }
  // fundador antes que todo, también con un pago pendiente
  expect(text(base({ grandfathered: true, state: 'suspended' }, ends))).toMatch(/es fundador/)
  expect(text(base({ grandfathered: true }, { kind: 'NONE', tier: null }))).toMatch(/es fundador/)
  // un plan clásico en pausa o con el cobro fallido lo dice aunque iba a renovarse. Si iba a terminar, dice que canceló (founder, 21-dic:
  // cancelar debiendo detiene el cobro), nunca «sigue activo» hasta el fin de un periodo que no pagó
  expect(text(base({ state: 'suspended' }, { currentPeriodEnd: D('2026-12-03') }))).toMatch(/Tu pago está pendiente/)
  expect(text(base({ state: 'suspended' }, ends))).toBe(`${PLAN_LINE} Cancelaste tu plan Pro y ya no intentaremos cobrarlo.`)
  expect(text(base({ state: 'past_due', gracePeriodEndsAt: D('2026-11-16') }, { currentPeriodEnd: D('2026-12-03') }))).toMatch(
    /antes del 16-nov-2026/,
  )
  // un contrato con un problema de pago lo dice aunque deja de renovarse
  expect(text(base({ state: 'none' }, { kind: 'CONTRACT', paymentIssue: 'REFUND', ...ends }))).toMatch(/reembolso o una disputa/)
  // la pausa y el pago pendiente son del plan clásico: una cortesía o un contrato dicen lo suyo
  expect(text(base({ state: 'past_due', gracePeriodEndsAt: D('2026-11-16') }, { kind: 'COMP', currentPeriodEnd: D('2026-11-30') }))).toBe(
    `${PLAN_LINE} Tu plan Pro es de cortesía hasta el 30-nov-2026.`,
  )
  expect(text(base({ state: 'suspended' }, { kind: 'CONTRACT', currentPeriodEnd: D('2026-12-03') }))).toBe(
    `${PLAN_LINE} Se renueva el 3-dic-2026.`,
  )
  // un problema de pago es de un contrato: en un plan clásico no se lee
  expect(text(base({}, { paymentIssue: 'DISPUTE', currentPeriodEnd: D('2026-12-03') }))).toBe(`${PLAN_LINE} Se renueva el 3-dic-2026.`)
})

it('the dates are calendar days in the zone of the venue, not of UTC', () => {
  // 05:30 UTC del 17 son las 23:30 del 16 en la CDMX y las 00:30 del 17 en Cancún
  const late = base({ state: 'past_due', gracePeriodEndsAt: '2026-11-17T05:30:00.000Z' })
  expect(text(late)).toMatch(/antes del 16-nov-2026 /)
  expect(text(late, { ...scope, timezone: 'America/Cancun' })).toMatch(/antes del 17-nov-2026 /)
  expect(text(base({}, { currentPeriodEnd: '2026-12-01T05:59:00.000Z' }))).toBe(`${PLAN_LINE} Se renueva el 30-nov-2026.`)
})

it('a venue named like a card number is omitted, and nothing else of the database is printed', () => {
  const poisoned = { ...scope, venueName: 'Corte 4111/1111/1111/1111' }
  expect(text(base({}, { currentPeriodEnd: D('2026-12-03') }), poisoned)).toBe(
    `Plan de ${SUPPORT_DATA_OMITTED} (corte 14:32): Pro. Se renueva el 3-dic-2026.`,
  )
  expect(text(base({ state: 'none' }, { kind: 'NONE', tier: null }), poisoned)).toBe(
    `${SUPPORT_DATA_OMITTED} (corte 14:32): Tu negocio está en el plan Gratis.`,
  )
  // el nombre del plan, el id de la suscripción o del contrato y el código del problema nunca salen
  expect(
    text(
      base(
        { planName: 'Plan Avoqado Pro 99999999', stripeSubscriptionId: 'sub_1Abc' },
        { subscriptionId: 'sub_1Abc', contractId: 'ckq7z1x2y0000abcd1234efgh', currentPeriodEnd: D('2026-12-03') },
      ),
    ),
  ).toBe(`${PLAN_LINE} Se renueva el 3-dic-2026.`)
})

/**
 * T-F16 · el Plan Básico, como lo decide el panel (`basicNotice` en planActions.ts y `PlanRow.tsx`, DASHBOARD 760a1c91):
 * - un contrato del Básico (`basicPlan`) le gana a la oferta y a la prueba que termina sin cobrar; con el plan en Gratis, la píldora de
 *   «Tu plan actual» es el Básico, con su nombre (`plan.basic.current` / `currentNoPrice`), y si hoy no da acceso lo dice (`inactive`);
 * - una prueba de Pro que termina sin cobrar (`trialModality: 'ENDS_FREE'`) con un Básico publicado cambia la frase de sus fechas por
 *   «Tu prueba termina el…» (`plan.basic.trialEnds`), después de lo que frena el plan;
 * - un plan de pago vivo sigue siendo «Tu plan actual» aunque haya un Básico; el fundador, antes que todo.
 * Nunca el precio (`basicPlan.price`, `basicOffer.price`): la B no da precios (diseño de la B, «Montos»). Los Básicos vencidos no llegan:
 * `getPlanState` sólo lee contratos sin terminar, así que la B dice Gratis, como el panel.
 */
describe('T-F16: the Plan Básico, as the panel says it', () => {
  const PRICE = { base: 499, gross: 578.84, currency: 'MXN' as const }
  const OFFER = { availableAt: null, price: PRICE, canEndProNow: false, discountEndsAt: null }
  const NONE = { kind: 'NONE' as const, tier: null }
  const basic = (active: boolean, name = 'Básico') => ({ basicPlan: { active, name, price: PRICE } })
  const noPrice = (shown: string) => expect(shown).not.toMatch(/\$|IVA|499|578|Gratis|contratar/i)

  it('a Básico that gives access today: the plan line says its name, without its price', () => {
    const shown = text(base({ state: 'none', ...basic(true) }, NONE))
    expect(shown).toBe('Plan de Café de Prueba (corte 14:32): Básico.')
    noPrice(shown)
  })

  it('a Básico that gives no access today says so (the panel: «Tu Básico no da acceso hoy»)', () => {
    const shown = text(base({ state: 'none', ...basic(false) }, NONE))
    expect(shown).toBe('Plan de Café de Prueba (corte 14:32): Básico. Tu Básico no da acceso hoy: revisa tus contrataciones en el panel.')
    noPrice(shown)
  })

  // T-F19 (Codex 1): el nombre de la publicación puede traer el precio y pasaba el cotejo como texto. La B dice la etiqueta fija.
  it('the B says the fixed label «Básico», never the name of its publication, which can carry its price', () => {
    for (const name of ['Básico $499 + IVA', 'Básico Estética', 'Básico 5512345678']) {
      const on = text(base({ state: 'none', ...basic(true, name) }, NONE))
      expect(on).toBe('Plan de Café de Prueba (corte 14:32): Básico.')
      noPrice(on)
      const off = text(base({ state: 'none', ...basic(false, name) }, NONE))
      expect(off).toBe('Plan de Café de Prueba (corte 14:32): Básico. Tu Básico no da acceso hoy: revisa tus contrataciones en el panel.')
      noPrice(off)
    }
  })

  // T-F19b: el candado revisa sólo lo que pone el plan; el nombre de la sucursal es un negocio, no un precio.
  it('a venue named «Tacos a 10 pesos» gets its plan as always: its name and «Básico»', () => {
    const at = { ...scope, venueName: 'Tacos a 10 pesos' }
    expect(text(base({ state: 'none', ...basic(true, 'Básico $499 + IVA') }, NONE), at)).toBe(
      'Plan de Tacos a 10 pesos (corte 14:32): Básico.',
    )
    expect(text(base({}, { currentPeriodEnd: D('2026-12-03') }), { ...scope, venueName: 'Café $ MXN IVA' })).toBe(
      'Plan de Café $ MXN IVA (corte 14:32): Pro. Se renueva el 3-dic-2026.',
    )
    expect(text(base({ state: 'none' }, NONE), at)).toBe('Tacos a 10 pesos (corte 14:32): Tu negocio está en el plan Gratis.')
  })

  it('withoutPrice: a currency sign or a money word in a text of the plan throws; the same inside the venue name does not', () => {
    const rendered = (venue: string, plan: string) => {
      const t = template(scope.timezone)
      return t.done(`Plan de ${t.text(venue)} (corte ${t.time(scope.now)}): ${plan}.`)
    }
    for (const plan of ['Básico $499', 'Básico ＄499', 'Básico 499 MXN', 'Básico + IVA', 'Básico de 499 pesos', 'Básico M\u200bXN'])
      expect(() => withoutPrice(rendered('Café de Prueba', plan), 'Café de Prueba')).toThrow()
    expect(withoutPrice(rendered('Tacos $10 pesos', 'Básico'), 'Tacos $10 pesos').text).toBe(
      'Plan de Tacos $10 pesos (corte 14:32): Básico.',
    )
    expect(withoutPrice(rendered('Viva Coyoacán', 'Pro'), 'Viva Coyoacán').text).toBe('Plan de Viva Coyoacán (corte 14:32): Pro.')
  })

  it('without a Básico (none, or one that already ended): Gratis as today, even with the Básico offered', () => {
    const today = 'Café de Prueba (corte 14:32): Tu negocio está en el plan Gratis.'
    expect(text(base({ state: 'none' }, NONE))).toBe(today)
    expect(text(base({ state: 'none', basicPlan: null, basicOffer: OFFER }, NONE))).toBe(today)
    // una prueba que termina sin cobrar sin plan vivo: el panel no enseña su renglón
    expect(text(base({ state: 'none', trialModality: 'ENDS_FREE', basicOffer: OFFER }, NONE))).toBe(today)
  })

  it('the founder comes first, also with a Básico', () => {
    expect(text(base({ grandfathered: true, ...basic(true) }, NONE))).toBe(
      'Café de Prueba (corte 14:32): Tu negocio es fundador: tienes todas las funciones sin costo.',
    )
  })

  it('a live paid plan stays «Tu plan actual» with a Básico on top: the B says that plan', () => {
    expect(text(base(basic(true), { currentPeriodEnd: D('2026-12-03') }))).toBe(`${PLAN_LINE} Se renueva el 3-dic-2026.`)
    // un contrato del Básico le gana a la prueba que termina sin cobrar (basicNotice lo revisa primero)
    expect(
      text(
        base(
          { state: 'trial', trialModality: 'ENDS_FREE', trialEndsAt: D('2026-12-01'), basicOffer: OFFER, ...basic(true) },
          { cancelAt: D('2026-12-01'), currentPeriodEnd: D('2026-12-01') },
        ),
      ),
    ).toBe(`${PLAN_LINE} Tu plan Pro sigue activo hasta el 1-dic-2026; después pasas a Gratis.`)
  })

  it('a Pro trial that ends without a charge, with the Básico published: «Tu prueba termina…», without its price', () => {
    const trial = (s: Partial<PlanState> = {}, o: Partial<PlanOrigin> = {}) =>
      base(
        { state: 'trial', trialModality: 'ENDS_FREE', trialEndsAt: D('2026-12-01'), basicOffer: OFFER, ...s },
        { cancelAt: D('2026-12-02'), currentPeriodEnd: D('2026-12-02'), ...o },
      )
    const shown = text(trial())
    // la fecha es la del fin de la prueba antes que la de la cancelación, como el panel
    expect(shown).toBe(`${PLAN_LINE} Tu prueba termina el 1-dic-2026. Ese día podrás contratar el Básico.`)
    expect(shown).not.toMatch(/\$|IVA|499|578/)
    expect(text(trial({ trialEndsAt: null }))).toBe(`${PLAN_LINE} Tu prueba termina el 2-dic-2026. Ese día podrás contratar el Básico.`)
    expect(text(trial({ trialEndsAt: null }, { cancelAt: null, currentPeriodEnd: null }))).toBe(
      `${PLAN_LINE} Cuando termine tu prueba podrás contratar el Básico.`,
    )
    // también sobre una cortesía (el panel lo revisa antes que la cortesía)
    expect(text(trial({ trialEndsAt: null }, { kind: 'COMP', cancelAt: null, currentPeriodEnd: D('2026-11-30') }))).toBe(
      `${PLAN_LINE} Tu prueba termina el 30-nov-2026. Ese día podrás contratar el Básico.`,
    )
    // sin un Básico publicado: lo de siempre, sin prometer el Básico
    expect(text(trial({ basicOffer: null }))).toBe(`${PLAN_LINE} Tu plan Pro sigue activo hasta el 2-dic-2026; después pasas a Gratis.`)
    expect(text(trial({ trialModality: 'RENEWS_AS_PRO' }, { cancelAt: null }))).toBe(`${PLAN_LINE} Tu primer cobro será el 2-dic-2026.`)
  })

  it('what blocks the plan is said before the end of the trial, as the panel', () => {
    const ends = { state: 'trial' as const, trialModality: 'ENDS_FREE' as const, basicOffer: OFFER, trialEndsAt: D('2026-12-01') }
    expect(text(base({ ...ends, state: 'suspended' }))).toMatch(/Tu pago está pendiente/)
    expect(text(base({ ...ends, state: 'past_due' }))).toMatch(/No pudimos cobrar tu plan/)
    expect(text(base({ ...ends, state: 'none' }, { kind: 'CONTRACT', paymentIssue: 'DISPUTE' }))).toMatch(/reembolso o una disputa/)
  })
})

const request = (day: DataRequest['day'], otherVenue = false): DataRequest => ({
  capability: 'plan_status',
  day,
  amount: null,
  time: null,
  otherVenue,
})

it('the catalog row: the texts, the permissions and the role of the panel page, without a plan gate', () => {
  expect({ ...planStatus, params: undefined, read: undefined, render: undefined }).toEqual({
    key: 'plan_status',
    label: 'el estado de tu plan',
    object: 'el estado del plan',
    aiHint:
      'Cómo está el plan de Avoqado de la sucursal: cuál tiene, si se renueva, si hay un pago pendiente o si está por terminar. Sin precios.',
    permissions: ['billing:read', 'billing:subscriptions:read'],
    roles: ['ADMIN', 'OWNER'],
    params: undefined,
    read: undefined,
    render: undefined,
  })
})

it('params never refuses: any day is the plan of today', () => {
  for (const day of [null, 'today', 'yesterday', 'other'] as const)
    expect(planStatus.params(request(day), '¿Cómo está mi plan?', scope)).toEqual({ ok: true, value: {} })
})

it('read asks the panel for the plan of the venue of the scope, without the pause offer and with Stripe bounded', async () => {
  const state = base({}, { currentPeriodEnd: D('2026-12-03') })
  ;(getPlanState as jest.Mock).mockResolvedValueOnce(state)
  // B4: el estado, más el nombre de cada plan de la versión vigente
  expect(await planStatus.read(scope, {})).toEqual({ ...state, nombres: { FREE: 'Gratis', PRO: 'Pro', PREMIUM: 'Premium' } })
  expect(getPlanState).toHaveBeenCalledWith(scope.venueId, { stripeTimeoutMs: 3000, degradar: true })
})

// Sin tarjeta no hay primer cobro: la prueba termina ese día (todas las altas desde el 30-nov).
describe('la prueba que empezó sin tarjeta', () => {
  const prueba = (s: Partial<PlanState> = {}, o: Partial<PlanOrigin> = {}) =>
    base({ state: 'trial', ...s }, { currentPeriodEnd: D('2026-11-20'), ...o })
  const leido = async (state: PlanState) => {
    ;(getPlanState as jest.Mock).mockResolvedValueOnce(state)
    return text(await planStatus.read(scope, {}))
  }
  afterEach(() => {
    mockSuscripcion = null
  })

  it('dice cuándo termina y que sólo se cobra con tarjeta, en vez de prometer un cobro', async () => {
    mockSuscripcion = { sinTarjeta: true }
    expect(await leido(prueba())).toBe(`${PLAN_LINE} Tu prueba termina el 20-nov-2026. Ese día sólo se cobra si ya guardaste una tarjeta.`)
  })

  it('con tarjeta, o si Stripe no contestó, la frase de hoy', async () => {
    for (const suscripcion of [{ sinTarjeta: false }, null]) {
      mockSuscripcion = suscripcion
      expect(await leido(prueba())).toBe(`${PLAN_LINE} Tu primer cobro será el 20-nov-2026.`)
    }
  })

  it('cancelada o suspendida siguen con sus frases; ya cobrada, se renueva', async () => {
    mockSuscripcion = { sinTarjeta: true }
    expect(await leido(prueba({}, { cancelAt: D('2026-11-20') }))).toBe(
      `${PLAN_LINE} Tu plan Pro sigue activo hasta el 20-nov-2026; después pasas a Gratis.`,
    )
    expect(await leido(prueba({ sucursalSuspendida: true }))).toBe(
      `${PLAN_LINE} Tu prueba termina el 20-nov-2026. Si para entonces la sucursal sigue suspendida, no se te cobrará y el plan terminará.`,
    )
    expect(await leido(prueba({ state: 'active' }))).toBe(`${PLAN_LINE} Se renueva el 20-nov-2026.`)
  })
})

it('render is renderPlan', () => {
  const state = base({ state: 'trial' }, { currentPeriodEnd: D('2026-11-20') })
  expect(planStatus.render(scope, {}, state)).toEqual(renderPlan(scope, state))
})

// B4 (final, S2): «después pasas a …» dice el nombre del plan Gratis de la versión del editor
it('a plan that ends says the FREE name of the editor version (v2 «Inicial»), and «Gratis» without one', () => {
  const state = base({}, { cancelAt: D('2026-12-03'), currentPeriodEnd: D('2026-12-03') })
  const v2 = renderPlan(scope, { ...state, nombres: { FREE: 'Inicial', PRO: 'Plus', PREMIUM: 'Premium' } })
  expect(checkRendered(v2, scope.timezone)).toBe(true)
  expect(v2.text).toContain('Tu plan Plus sigue activo hasta el 3-dic-2026; después pasas a Inicial.')
  expect(v2.text).not.toMatch(/Gratis/)
  const v1 = renderPlan(scope, state)
  expect(v1.text).toContain('después pasas a Gratis.')
})

// B4 (final, S3): el estado y los nombres se piden a la vez, no uno después del otro
it('read starts the plan state and the names at the same time', async () => {
  const orden: string[] = []
  let soltarEstado!: (s: PlanState) => void
  ;(getPlanState as jest.Mock).mockImplementationOnce(() => {
    orden.push('estado')
    return new Promise<PlanState>(r => (soltarEstado = r))
  })
  const nombres = jest.requireMock('@/services/billing/nombresDeLosPlanes').nombresDeLosPlanes as jest.Mock
  nombres.mockImplementationOnce(async () => {
    orden.push('nombres')
    return { FREE: 'Gratis', PRO: 'Pro', PREMIUM: 'Premium' }
  })
  const lectura = planStatus.read(scope, {})
  // Ola r6 (F): el estado espera a la puerta de planes libres (un tick); los nombres, no.
  await new Promise(r => setImmediate(r))
  // Con el estado todavía sin contestar, los nombres ya se pidieron
  expect(orden.sort()).toEqual(['estado', 'nombres'])
  soltarEstado(base())
  await lectura
})

// Coherencia B1 r1 #4: con planes libres, el bot dice el plan nuevo que manda (el mismo de «Tu plan» y del MCP), nunca «Gratis».
describe('coherencia #4: el plan nuevo que manda', () => {
  const v2 = (o: Partial<PlanOrigin> = {}) =>
    base({ state: 'none', planId: 'PLUS_2', planName: 'Plus' }, { kind: 'CONTRACT', tier: null, planId: 'PLUS_2', ...o })

  it('un plan v2 pagado con tarjeta (CONTRACT con su planId): su nombre y cuándo se renueva o deja de renovarse', () => {
    expect(text(v2({ currentPeriodEnd: D('2026-12-03') }))).toBe('Plan de Café de Prueba (corte 14:32): Plus. Se renueva el 3-dic-2026.')
    expect(text(v2({ currentPeriodEnd: D('2026-12-03'), cancelAt: D('2026-12-03') }))).toBe(
      'Plan de Café de Prueba (corte 14:32): Plus. Tu plan Plus deja de renovarse el 3-dic-2026.',
    )
  })

  // Ola r6 (M): «sigue hasta» (ya no se renueva) nunca tapa la frase del reembolso o la disputa de esa compra.
  it('(ola r6, M) sin renovar pero con un reembolso o una disputa: la frase de la disputa', () => {
    const sinRenovar = (paymentIssue: PlanOrigin['paymentIssue']) =>
      ({
        ...v2({ currentPeriodEnd: D('2026-12-03'), paymentIssue }),
        planesLibres: true,
        obligacion: null,
        finDeGracia: D('2026-12-06'),
      }) as PlanState
    expect(text(sinRenovar(null))).toBe('Plan de Café de Prueba (corte 14:32): Plus. Tu plan Plus sigue hasta el 6-dic-2026.')
    expect(text(sinRenovar('DISPUTE'))).toBe(
      'Plan de Café de Prueba (corte 14:32): Plus. Un reembolso o una disputa afectó el pago de esta compra. Estamos revisando su acceso. Las funciones pagadas por otras compras se conservan.',
    )
  })

  it.each([
    ['PRUEBA', 'Tu prueba termina el 3-dic-2026.'],
    ['CORTESIA', 'Tu plan Plus es de cortesía hasta el 3-dic-2026.'],
    ['PREPAGO', 'Tu plan Plus está pagado hasta el 3-dic-2026.'],
    ['PRORROGA', 'Tu plan Plus sigue hasta el 3-dic-2026.'],
  ])('un plan local %s: su nombre y hasta cuándo', (tipo, frase) => {
    const local = { tipo, planId: 'PLUS_2', planName: 'Plus', hasta: D('2026-12-03') }
    const estado = {
      ...base({ state: 'none', planId: 'PLUS_2', planName: 'Plus', planLocal: local }, { kind: 'NONE', tier: null }),
      planesLibres: true as const,
    }
    expect(text(estado)).toBe(`Plan de Café de Prueba (corte 14:32): Plus. ${frase}`)
  })

  // El fin guardado es el primer instante SIN acceso: «hasta el X» es el último día CON acceso.
  it.each([
    ['America/Mexico_City', 'a las 0:00 del 23', '2027-01-23T06:00:00.000Z'],
    ['America/Mexico_City', 'a media tarde del 22', '2027-01-22T21:00:00.000Z'],
    ['America/Tijuana', 'a las 0:00 del 23', '2027-01-23T08:00:00.000Z'],
    ['America/Tijuana', 'a media tarde del 22', '2027-01-22T23:00:00.000Z'],
  ])('en %s, un plan local que acaba %s dice «hasta el 22», en los cuatro tipos', (timezone, _, hasta) => {
    for (const tipo of ['PRUEBA', 'CORTESIA', 'PREPAGO', 'PRORROGA']) {
      const local = { tipo, planId: 'PLUS_2', planName: 'Plus', hasta }
      const estado = {
        ...base({ state: 'none', planId: 'PLUS_2', planName: 'Plus', planLocal: local }, { kind: 'NONE', tier: null }),
        planesLibres: true as const,
      }
      expect(text(estado, { ...scope, timezone })).toMatch(/ el 22-ene-2027\.$/)
    }
  })

  it('a las 0:00 del 23, el cobro que no se hizo y «sigue hasta» también dicen el 22', () => {
    const fin = '2027-01-23T06:00:00.000Z'
    const conV2 = { ...v2({ currentPeriodEnd: fin }), planesLibres: true as const }
    expect(text({ ...conV2, cobroFallido: { el: D('2027-01-20'), hasta: fin } })).toMatch(/Tienes hasta el 22-ene-2027\.$/)
    expect(text({ ...conV2, obligacion: null, finDeGracia: fin } as PlanState)).toMatch(/Tu plan Plus sigue hasta el 22-ene-2027\.$/)
  })

  it('con el interruptor apagado (sin la marca de planStatus) un plan local sigue como hoy, byte por byte', () => {
    const local = { tipo: 'PREPAGO', planId: 'PLUS_2', planName: 'Plus', hasta: D('2026-12-03') }
    expect(text(base({ state: 'none', planLocal: local }, { kind: 'NONE', tier: null }))).toBe(
      'Café de Prueba (corte 14:32): Tu negocio está en el plan Gratis.',
    )
    // hz:e5b93316:D3: una fecha que ya pasó (hoy es el 12-nov) tampoco se dice apagado (antes, sólo con planes libres).
    expect(text(base({}, { currentPeriodEnd: D('2026-11-01') }))).toBe(PLAN_LINE)
    expect(text(base({ state: 'trial' }, { currentPeriodEnd: D('2026-11-01') }))).toBe(PLAN_LINE)
    expect(text(v2({ currentPeriodEnd: D('2026-11-01') }))).toBe('Plan de Café de Prueba (corte 14:32): Plus.')
    // Prendido, nunca una renovación ni un primer cobro con una fecha que ya pasó.
    const prendido = (estado: PlanState) => ({ ...estado, planesLibres: true as const })
    expect(text(prendido(base({}, { currentPeriodEnd: D('2026-11-01') })))).toBe(PLAN_LINE)
    expect(text(prendido(base({ state: 'trial' }, { currentPeriodEnd: D('2026-11-01') })))).toBe(PLAN_LINE)
  })

  it('read marca planesLibres sólo con el interruptor prendido (apagado, la lectura de hoy)', async () => {
    const state = base()
    ;(getPlanState as jest.Mock).mockResolvedValue(state)
    expect(await planStatus.read(scope, {})).not.toHaveProperty('planesLibres')
    mockListos = true
    try {
      expect(await planStatus.read(scope, {})).toMatchObject({ planesLibres: true })
    } finally {
      mockListos = false
    }
  })

  it('(ola r6, F) prendido con la v1 vigente: la lectura de develop; una fecha que ya pasó no se dice (hz:e5b93316:D3)', async () => {
    const state = base({}, { currentPeriodEnd: D('2026-11-01') })
    ;(getPlanState as jest.Mock).mockResolvedValue(state)
    mockListos = true
    mockConV2 = false
    try {
      const leido = await planStatus.read(scope, {})
      expect(leido).not.toHaveProperty('planesLibres')
      expect(getPlanState).toHaveBeenLastCalledWith(scope.venueId, { stripeTimeoutMs: 3000, degradar: true })
      expect(text(leido)).toBe(PLAN_LINE)
    } finally {
      mockListos = false
      mockConV2 = true
    }
  })

  // Ola r3 #8 (coherencia r2 #3): con la renovación fallida, el bot dice lo de «Tu plan» (sus mismas dos fechas), nunca «Se renueva».
  it('(ola r3 #8) una renovación que falló: «No pudimos cobrar tu tarjeta…», con un plan v2 o con un plan local', () => {
    const cobroFallido = { el: D('2026-12-03'), hasta: D('2026-12-06') }
    const fallo = 'No pudimos cobrar tu tarjeta el 3-dic-2026. Tienes hasta el 6-dic-2026.'
    const conV2 = { ...v2({ currentPeriodEnd: D('2026-12-03') }), planesLibres: true as const, cobroFallido }
    expect(text(conV2)).toBe(`Plan de Café de Prueba (corte 14:32): Plus. ${fallo}`)
    const local = { tipo: 'PRUEBA', planId: 'PLUS_2', planName: 'Plus', hasta: D('2026-12-03') }
    const estado = base({ state: 'none', planId: 'PLUS_2', planName: 'Plus', planLocal: local }, { kind: 'NONE', tier: null })
    const conLocal = { ...estado, planesLibres: true as const, cobroFallido }
    expect(text(conLocal)).toBe(`Plan de Café de Prueba (corte 14:32): Plus. ${fallo}`)
    // Sin la marca del interruptor, lo de hoy.
    expect(text({ ...v2({ currentPeriodEnd: D('2026-12-03') }), cobroFallido })).toBe(
      'Plan de Café de Prueba (corte 14:32): Plus. Se renueva el 3-dic-2026.',
    )
  })

  // B4 P6 T4: si Avoqado no lo intentó (ya no era lo que autorizó), no se le echa la culpa a su tarjeta. El estado, el de la obligación.
  it('(B4 P6) un cobro que no se hizo (REVISAR): con un plan v2, uno local o en Gratis, sus dos fechas y sin inventar la causa', () => {
    const revisar = {
      planesLibres: true as const,
      cobroFallido: { el: D('2026-12-03'), hasta: D('2026-12-06') },
      obligacion: { tipo: 'APUNTE', planId: 'BASICO_2', planName: 'Básico', estado: 'REVISAR', seCobraEl: D('2026-12-03') },
    }
    const frase = 'No se hizo el cobro de tu plan del 3-dic-2026. Tienes hasta el 6-dic-2026 para pagarlo.'
    const local = { tipo: 'PRUEBA', planId: 'PLUS_2', planName: 'Plus', hasta: D('2026-12-03') }
    const conLocal = base({ state: 'none', planId: 'PLUS_2', planName: 'Plus', planLocal: local }, { kind: 'NONE', tier: null })
    const conPlan = `Plan de Café de Prueba (corte 14:32): Plus. ${frase}`
    expect(text({ ...v2({ currentPeriodEnd: D('2026-12-03') }), ...revisar } as unknown as PlanState)).toBe(conPlan)
    expect(text({ ...conLocal, ...revisar } as unknown as PlanState)).toBe(conPlan)
    expect(text({ ...base({ state: 'none' }, { kind: 'NONE', tier: null }), ...revisar } as unknown as PlanState)).toBe(
      `Café de Prueba (corte 14:32): Tu negocio está en el plan Gratis. ${frase}`,
    )
  })

  it('(ola r3 #8) read pide a «Tu plan» lo de la tarjeta sólo con el interruptor prendido (apagado, la llamada de hoy)', async () => {
    ;(getPlanState as jest.Mock).mockResolvedValue(base())
    await planStatus.read(scope, {})
    expect(getPlanState).toHaveBeenLastCalledWith(scope.venueId, { stripeTimeoutMs: 3000, degradar: true })
    mockListos = true
    try {
      await planStatus.read(scope, {})
      expect(getPlanState).toHaveBeenLastCalledWith(scope.venueId, {
        stripeTimeoutMs: 3000,
        degradar: true,
        conBotones: true,
      })
    } finally {
      mockListos = false
    }
  })

  // Ola r6 (E): el verificador del bot coteja los huecos en el orden del texto; lo que paga la tarjeta va después de la cobertura.
  it('(ola r6, E) cobertura y lo que paga la tarjeta: pasan el verificador del bot (`text` lo exige)', () => {
    const cortesia = { tipo: 'CORTESIA', planId: 'PREMIUM', planName: 'Premium', hasta: D('2026-12-03') }
    const conCortesia = (obligacion: unknown) => ({
      ...base({ state: 'none', planId: 'PREMIUM', planName: 'Premium', planLocal: cortesia }, { kind: 'NONE', tier: null }),
      planesLibres: true as const,
      obligacion,
    })
    const ob = (estado: string, seCobraEl: string) => ({ tipo: 'APUNTE', planId: 'BASICO_2', planName: 'Básico', estado, seCobraEl })
    expect(text(conCortesia(ob('AL_DIA', D('2026-12-20'))) as PlanState)).toBe(
      'Plan de Café de Prueba (corte 14:32): Premium. Tu plan Premium es de cortesía hasta el 3-dic-2026. Tu tarjeta paga tu plan Básico el 20-dic-2026.',
    )
    expect(text(conCortesia(ob('COBRANDO', D('2026-11-12'))) as PlanState)).toBe(
      'Plan de Café de Prueba (corte 14:32): Premium. Tu plan Premium es de cortesía hasta el 3-dic-2026. Estamos cobrando tu plan Básico con tu tarjeta.',
    )
    // Un plan v2 cuyo periodo terminó y Stripe todavía cobra: la línea del plan antes que «Estamos cobrando».
    const cobrandoV2 = {
      ...v2({ currentPeriodEnd: D('2026-11-01') }),
      planesLibres: true as const,
      obligacion: ob('COBRANDO', D('2026-11-01')) as unknown,
    }
    expect(text(cobrandoV2 as PlanState)).toBe(
      'Plan de Café de Prueba (corte 14:32): Plus. Estamos cobrando tu plan Básico con tu tarjeta.',
    )
  })

  // B4 P6: se le devolvió su último cobro y la suscripción sigue viva: la línea de Gratis dice también lo que ella paga.
  it('(B4 P6) Gratis con una suscripción viva: lo que su tarjeta le va a cobrar, sin precio; sin ella, la línea de hoy', () => {
    const gratis = (extra: object, planesLibres?: true) =>
      ({ ...base({ state: 'none' }, { kind: 'NONE', tier: null }), ...(planesLibres && { planesLibres }), ...extra }) as PlanState
    const ob = (estado: string, seCobraEl: string) => ({
      obligacion: { tipo: 'SUSCRIPCION', planId: 'BASICO_2', planName: 'Básico', estado, seCobraEl, importeCents: 57884 },
    })
    const enGratis = 'Café de Prueba (corte 14:32): Tu negocio está en el plan Gratis.'
    expect(text(gratis(ob('AL_DIA', D('2026-12-05')), true))).toBe(`${enGratis} Tu tarjeta paga tu plan Básico el 5-dic-2026.`)
    expect(text(gratis(ob('COBRANDO', D('2026-11-12')), true))).toBe(`${enGratis} Estamos cobrando tu plan Básico con tu tarjeta.`)
    const cobroFallido = { el: D('2026-11-11'), hasta: D('2026-11-14') }
    expect(text(gratis({ ...ob('FALLO', D('2026-11-11')), cobroFallido }, true))).toBe(
      `${enGratis} No pudimos cobrar tu tarjeta el 11-nov-2026. Tienes hasta el 14-nov-2026.`,
    )
    // Con el mes anterior todavía en sus 3 días (la renovación se devolvió), su plan manda: también cuándo se le cobra.
    const enSus3Dias = { ...v2({ currentPeriodEnd: D('2026-11-11') }), planesLibres: true as const, ...ob('AL_DIA', D('2026-12-11')) }
    expect(text(enSus3Dias as unknown as PlanState)).toBe(
      'Plan de Café de Prueba (corte 14:32): Plus. Tu tarjeta paga tu plan Básico el 11-dic-2026.',
    )
    // Sin nada que cobrarle, o con el interruptor apagado, letra por letra lo de hoy.
    expect(text(gratis({ obligacion: null, cobroFallido: null }, true))).toBe(enGratis)
    expect(text(gratis(ob('AL_DIA', D('2026-12-05'))))).toBe(enGratis)
  })

  it('el fundador va primero, también con un plan nuevo', () => {
    expect(text({ ...v2(), grandfathered: true })).toBe(
      'Café de Prueba (corte 14:32): Tu negocio es fundador: tienes todas las funciones sin costo.',
    )
  })
})
