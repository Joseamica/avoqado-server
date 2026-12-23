import { monthlyMrrFromPrice, buildOverviewCounts } from '@/services/superadmin/subscription.service'
import type { SuperadminVenueSubscription } from '@/services/superadmin/subscription.service'
import { prismaMock } from '../../../__helpers__/setup'
import {
  activateVenuePlan,
  deactivateVenuePlan,
  grantVenuePlanTrial,
  getSubscriptionsForSuperadmin,
  getSubscriptionOverview,
  adjustVenuePlanEndDate,
  getVenueSubscription,
  getVenueSubscriptions,
} from '@/services/superadmin/subscription.service'
import { MASTER_ADMIN_PRINCIPAL_ID } from '@/lib/authPrincipals'

// Stripe is mocked module-wide; resolve subs/prices deterministically.
// Planes libres (B4): sin obligaciones locales (el guardia 409 PLAN_LOCAL_VIGENTE se prueba en planLocalVigente.test.ts).
// B4 T2: la lista y el MCP leen el estado común EN LOTE (`estadosDelPlanPorLote`), no uno por uno.
const clasico = { manda: { fuente: 'CLASICO' }, obligacion: null }
const loteDe =
  (porNegocio: Record<string, unknown> = {}, ilegibles: string[] = [], locales: Record<string, unknown[]> = {}) =>
  async (ids: string[]): Promise<unknown> => {
    // Como el de verdad: un negocio sale en `estados` (con sus contratos en `locales`) o en `ilegibles`, nunca en los dos.
    const legibles = ids.filter(id => !ilegibles.includes(id))
    return {
      estados: new Map(legibles.map(id => [id, porNegocio[id] ?? clasico])),
      ilegibles: new Set(ids.filter(id => ilegibles.includes(id))),
      locales: new Map(legibles.map(id => [id, locales[id] ?? []])),
    }
  }
const mockLote = jest.fn(loteDe())
jest.mock('@/services/planesLibres/planQueManda', () => ({
  ...jest.requireActual('@/services/planesLibres/planQueManda'),
  exigirSinObligacionLocal: jest.fn(async () => undefined),
  estadosDelPlanPorLote: (...a: unknown[]) => (mockLote as (...x: unknown[]) => unknown)(...a),
}))
jest.mock('stripe')
// hz:e0fc2249:D3: «Desactivar plan» recorta al equipo al tope de Gratis con el recorte de siempre.
const mockRecorte = jest.fn().mockResolvedValue({ apagados: 0, espera: null })
jest.mock('@/services/planesLibres/vigilante.service', () => ({
  ...jest.requireActual('@/services/planesLibres/vigilante.service'),
  recortarTrasPlanClasico: (...a: unknown[]) => mockRecorte(...a),
}))

// La lista y el resumen cuentan aparte a las sucursales sin plan: aquí, ninguna (el cruce, en suscripcionesPaginadas.integration.test.ts).
beforeEach(() => prismaMock.venue.count.mockResolvedValue(0))

describe('monthlyMrrFromPrice', () => {
  it('monthly price: cents → pesos as-is', () => {
    expect(monthlyMrrFromPrice({ unit_amount: 115884, recurring: { interval: 'month', interval_count: 1 } })).toBe(1158.84)
  })
  it('annual price: divides by 12', () => {
    // 11588.40 / yr → 965.70 / mo
    expect(monthlyMrrFromPrice({ unit_amount: 1158840, recurring: { interval: 'year', interval_count: 1 } })).toBeCloseTo(965.7, 2)
  })
  it('multi-month interval normalizes by interval_count', () => {
    // 3-month price of $300 → $100/mo
    expect(monthlyMrrFromPrice({ unit_amount: 30000, recurring: { interval: 'month', interval_count: 3 } })).toBe(100)
  })
  it('returns 0 for null/odd input', () => {
    expect(monthlyMrrFromPrice(null)).toBe(0)
    expect(monthlyMrrFromPrice({ unit_amount: null, recurring: { interval: 'month', interval_count: 1 } })).toBe(0)
  })
})

describe('buildOverviewCounts', () => {
  const rows = (states: SuperadminVenueSubscription['state'][]): SuperadminVenueSubscription[] =>
    states.map((state, i) => ({
      venueId: `v${i}`,
      name: `V${i}`,
      slug: `v${i}`,
      planTier: 'PRO',
      state,
      trialEndsAt: null,
      currentPeriodEnd: null,
      mrr: state === 'active' || state === 'trial' ? 1000 : 0,
      stripeSubscriptionId: null,
      owner: { name: null, email: null },
    }))

  it('tallies each state + total', () => {
    const c = buildOverviewCounts(rows(['active', 'active', 'trial', 'suspended', 'none', 'canceling']))
    expect(c).toMatchObject({ active: 2, trial: 1, suspended: 1, none: 1, canceling: 1, past_due: 0, canceled: 0, total: 6 })
  })
  it('empty fleet → all zeros', () => {
    expect(buildOverviewCounts([])).toEqual({
      active: 0,
      trial: 0,
      canceling: 0,
      past_due: 0,
      suspended: 0,
      canceled: 0,
      none: 0,
      total: 0,
    })
  })
})

const future = new Date(Date.now() + 5 * 86400_000)

function venueRow(over: Partial<any> = {}) {
  return {
    id: 'cven1',
    name: 'Lagree HQ',
    slug: 'lagree-hq',
    planTier: 'PRO',
    features: [
      {
        active: true,
        endDate: null,
        suspendedAt: null,
        gracePeriodEndsAt: null,
        stripeSubscriptionId: 'sub_1',
        stripePriceId: 'price_m',
        monthlyPrice: { toString: () => '1158.84' },
      },
    ],
    staff: [{ role: 'OWNER', staff: { firstName: 'Ana', lastName: 'Ruiz', email: 'ana@x.mx' } }],
    ...over,
  }
}

describe('getSubscriptionsForSuperadmin', () => {
  beforeEach(() => {
    prismaMock.venue.findMany.mockResolvedValue([venueRow()])
    // Stripe sub: active, monthly, current_period_end in 30d
    const Stripe = require('stripe')
    Stripe.prototype.subscriptions = {
      retrieve: jest.fn().mockResolvedValue({
        status: 'active',
        cancel_at_period_end: false,
        current_period_end: Math.floor(future.getTime() / 1000),
        items: { data: [{ price: { id: 'price_m', unit_amount: 115884, recurring: { interval: 'month', interval_count: 1 } } }] },
      }),
    }
  })

  it('maps a venue with active PLAN_PRO to state=active + MRR from Stripe price', async () => {
    const { items, total } = await getSubscriptionsForSuperadmin({ page: 1, pageSize: 25 })
    expect(total).toBe(1)
    expect(items[0]).toMatchObject({
      venueId: 'cven1',
      name: 'Lagree HQ',
      planTier: 'PRO',
      state: 'active',
      mrr: 1158.84,
      stripeSubscriptionId: 'sub_1',
      owner: { name: 'Ana Ruiz', email: 'ana@x.mx' },
    })
  })

  it('filters by state (server re-derives, then filters)', async () => {
    const { items } = await getSubscriptionsForSuperadmin({ page: 1, pageSize: 25, state: ['suspended'] })
    expect(items).toHaveLength(0) // the one venue is active
  })

  it('venue with NO PLAN_PRO feature → state=none, mrr=0, currentPeriodEnd=null', async () => {
    prismaMock.venue.findMany.mockResolvedValue([venueRow({ features: [] })])
    const { items } = await getSubscriptionsForSuperadmin({ page: 1, pageSize: 25 })
    expect(items[0]).toMatchObject({ state: 'none', mrr: 0, currentPeriodEnd: null, stripeSubscriptionId: null })
  })

  it('prueba dada por Avoqado, sin suscripción de Stripe: $0, no su precio de lista (hz:126035cb:D11)', async () => {
    prismaMock.venue.findMany.mockResolvedValue([
      venueRow({
        features: [
          {
            active: true,
            endDate: future,
            suspendedAt: null,
            gracePeriodEndsAt: null,
            stripeSubscriptionId: null,
            stripePriceId: null,
            monthlyPrice: { toString: () => '1158.84' },
          },
        ],
      }),
    ])
    const { items } = await getSubscriptionsForSuperadmin({ page: 1, pageSize: 25 })
    expect(items[0]).toMatchObject({ state: 'trial', mrr: 0, stripeSubscriptionId: null, currentPeriodEnd: null })
    expect(items[0].trialEndsAt).toBe(future.toISOString())
  })
})

// hz:126035cb:D11: el ingreso del mes es lo que Stripe cobra HOY; antes, sin importe se ponía el precio de lista de la fila.
describe('ingreso del mes: sólo lo que Stripe cobra hoy', () => {
  const plan = (over: object = {}) => {
    const v = venueRow()
    return { ...v, features: [{ ...v.features[0], ...over }] }
  }
  const stripeDice = (over: object = {}, unit_amount: number | null = 115884) =>
    jest.fn().mockResolvedValue({
      status: 'active',
      cancel_at_period_end: false,
      items: { data: [{ price: { id: 'price_m', unit_amount, recurring: { interval: 'month', interval_count: 1 } } }] },
      ...over,
    })
  const leer = async (fila: object, retrieve: jest.Mock) => {
    require('stripe').prototype.subscriptions = { retrieve }
    prismaMock.venue.findMany.mockResolvedValue([fila] as never)
    const { items } = await getSubscriptionsForSuperadmin({ page: 1, pageSize: 25 })
    return { fila: items[0], resumen: await getSubscriptionOverview() }
  }

  it('al corriente en Stripe: lo que cobra Stripe, no el precio de lista', async () => {
    const { fila, resumen } = await leer(plan({ monthlyPrice: { toString: () => '1999' } }), stripeDice())
    expect(fila).toMatchObject({ state: 'active', mrr: 1158.84 })
    expect(resumen.mrr.total).toBe(1158.84)
  })

  it('plan regalado (activo, sin suscripción de Stripe): sigue activo y suma $0', async () => {
    const retrieve = stripeDice()
    const { fila, resumen } = await leer(plan({ stripeSubscriptionId: null }), retrieve)
    expect(fila).toMatchObject({ state: 'active', mrr: 0 })
    expect(fila.ilegible).toBeUndefined()
    expect(resumen).toMatchObject({ mrr: { total: 0 }, counts: { active: 1 } })
    expect(retrieve).not.toHaveBeenCalled()
  })

  it('en prueba en Stripe: $0 aunque su suscripción ya tenga precio, con o sin el fin de la prueba en la base', async () => {
    const { fila, resumen } = await leer(plan({ endDate: future }), stripeDice({ status: 'trialing' }))
    expect(fila).toMatchObject({ state: 'trial', mrr: 0 })
    expect(resumen).toMatchObject({ mrr: { total: 0 }, counts: { trial: 1 } })
    expect((await leer(plan(), stripeDice({ status: 'trialing' }))).fila.mrr).toBe(0)
  })

  it('una suscripción viva de $0 en Stripe vale $0', async () => {
    expect((await leer(plan(), stripeDice({}, 0))).fila).toMatchObject({ state: 'active', mrr: 0 })
  })

  it('activa en la base pero terminada en Stripe: ya no cobra, $0', async () => {
    expect((await leer(plan(), stripeDice({ status: 'canceled' }))).fila.mrr).toBe(0)
  })

  it('Stripe no contestó: la fila sale ilegible y el resumen la cuenta aparte; ni $0 callado ni precio de lista', async () => {
    const { fila, resumen } = await leer(plan(), jest.fn().mockRejectedValue(new Error('timeout')))
    expect(fila).toMatchObject({ mrr: 0, ilegible: true })
    expect(resumen).toMatchObject({ mrr: { total: 0 }, ilegibles: 1, counts: { active: 0, total: 0 } })
  })

  it('Stripe no contestó, pero su prueba o su suspensión ya dicen $0: la fila se lee como siempre', async () => {
    const caido = jest.fn().mockRejectedValue(new Error('timeout'))
    for (const [over, state] of [
      [{ endDate: future }, 'trial'],
      [{ suspendedAt: new Date() }, 'suspended'],
    ] as const) {
      const { fila } = await leer(plan(over), caido)
      expect(fila).toMatchObject({ state, mrr: 0 })
      expect(fila.ilegible).toBeUndefined()
    }
  })

  describe('Stripe contesta «demasiadas peticiones» (429)', () => {
    const limite = Object.assign(new Error('Request rate limit exceeded'), { statusCode: 429 })
    let espera: jest.SpyInstance
    // Sin esperas reales: cada pausa del reintento termina al momento.
    beforeEach(() => {
      espera = jest.spyOn(global, 'setTimeout').mockImplementation(((fn: () => void) => (fn(), 0)) as never)
    })
    afterEach(() => espera.mockRestore())

    it('y luego contesta: la fila se lee y suma', async () => {
      const { fila, resumen } = await leer(plan(), stripeDice().mockRejectedValueOnce(limite).mockRejectedValueOnce(limite))
      expect(fila).toMatchObject({ state: 'active', mrr: 1158.84 })
      expect(fila.ilegible).toBeUndefined()
      expect(resumen).toMatchObject({ mrr: { total: 1158.84 }, counts: { active: 1 } })
      expect(resumen.ilegibles).toBeUndefined()
    })

    it('siempre: «No se pudo leer», sin sumar, tras pocos intentos', async () => {
      const retrieve = jest.fn().mockRejectedValue(limite)
      const { fila, resumen } = await leer(plan(), retrieve)
      expect(fila).toMatchObject({ mrr: 0, ilegible: true })
      expect(resumen).toMatchObject({ mrr: { total: 0 }, ilegibles: 1 })
      expect(retrieve).toHaveBeenCalledTimes(2 * 4) // la lista y el resumen: un intento y tres reintentos cada uno
    })

    it('un corte de conexión no se reintenta: una sola llamada por lectura', async () => {
      const retrieve = jest
        .fn()
        .mockRejectedValue(Object.assign(new Error('timeout'), { type: 'StripeConnectionError', code: 'ETIMEDOUT' }))
      const { fila } = await leer(plan(), retrieve)
      expect(fila).toMatchObject({ mrr: 0, ilegible: true })
      expect(retrieve).toHaveBeenCalledTimes(2) // la lista y el resumen
    })
  })

  // Ronda 1: en pausa o con cupón, Stripe la sigue diciendo `active` con su precio de lista.
  const FIN = Math.floor(Date.now() / 1000) + 20 * 86400
  const conFin = (over: object = {}, precio: object = {}) =>
    stripeDice({
      items: {
        data: [
          {
            current_period_end: FIN,
            price: { product: 'prod_pro', unit_amount: 115884, recurring: { interval: 'month', interval_count: 1 }, ...precio },
          },
        ],
      },
      ...over,
    })

  it.each([
    ['sin fecha para reanudarse', { behavior: 'void' }],
    ['hasta después del fin del periodo', { behavior: 'void', resumes_at: FIN + 86400 }],
  ])('cobro en pausa %s: $0 y sin una renovación que no se cobrará', async (_n, pause_collection) => {
    const { fila, resumen } = await leer(plan(), conFin({ pause_collection }))
    expect(fila).toMatchObject({ state: 'active', mrr: 0, currentPeriodEnd: null })
    expect(fila.ilegible).toBeUndefined()
    expect(resumen).toMatchObject({ mrr: { total: 0 }, counts: { active: 1 } })
  })

  it('pausa que se reanuda antes del fin del periodo: sí se cobrará, suma', async () => {
    const { fila } = await leer(plan(), conFin({ pause_collection: { behavior: 'void', resumes_at: FIN - 86400 } }))
    expect(fila).toMatchObject({ state: 'active', mrr: 1158.84, currentPeriodEnd: new Date(FIN * 1000).toISOString() })
  })

  it('baja guardada sólo como `cancel_at`: antes o en el fin del periodo es «Por cancelar» y $0; después, todavía cobra', async () => {
    for (const cancel_at of [FIN - 86400, FIN]) {
      expect((await leer(plan(), conFin({ cancel_at }))).fila).toMatchObject({ state: 'canceling', mrr: 0 })
    }
    expect((await leer(plan(), conFin({ cancel_at: FIN + 86400 }))).fila).toMatchObject({ state: 'active', mrr: 1158.84 })
  })

  const cupon = (c: object) => ({ discounts: [{ source: { coupon: { duration: 'forever', ...c } } }] })
  const anual = { unit_amount: 1158840, recurring: { interval: 'year', interval_count: 1 } }
  it.each([
    ['fijo', { amount_off: 23200, currency: 'mxn' }, {}, 926.84],
    ['de porcentaje', { percent_off: 30 }, {}, 811.19],
    ['del 100 %', { percent_off: 100 }, {}, 0],
    ['fijo en un anual: se resta antes de dividir entre 12', { amount_off: 120000, currency: 'mxn' }, anual, 865.7],
    ['limitado a este plan', { percent_off: 30, applies_to: { products: ['prod_pro'] } }, {}, 811.19],
    ['limitado a otro plan: no descuenta nada', { percent_off: 30, applies_to: { products: ['prod_otro'] } }, {}, 1158.84],
  ])('cupón %s: suma lo que paga', async (_n, c, precio, esperado) => {
    const retrieve = conFin(cupon(c), precio)
    const { fila, resumen } = await leer(plan(), retrieve)
    expect(fila).toMatchObject({ state: 'active', mrr: esperado })
    expect(fila.ilegible).toBeUndefined()
    expect(resumen.mrr.total).toBe(esperado)
  })

  // Ronda 2: un cupón de N meses sólo cuenta si toca un cobro, el del periodo de hoy o el siguiente. En días: el inicio y el fin del
  // periodo, y el inicio y el fin del cupón (`null`: no trae la fecha).
  it.each([
    ['anual, 3 meses aceptados a la mitad: vence sin tocar un cobro', 'repeating', [-180, 185], [-1, 89], 965.7],
    ['anual, vence justo al renovar: tampoco lo toca', 'repeating', [-275, 90], [-1, 90], 965.7],
    ['anual, 3 meses aceptados a menos de 3 de renovar', 'repeating', [-300, 65], [-1, 89], 675.99],
    ['anual comprado con el cupón, ya vencido', 'repeating', [-180, 185], [-180, -90], 675.99],
    ['anual comprado con el cupón, puesto unas horas después', 'repeating', [-180, 185], [-179.5, -90], 675.99],
    ['mensual en su último mes con cupón', 'repeating', [-10, 20], [-75, 15], 811.19],
    ['anual, «una vez» puesto a medio periodo: espera al siguiente cobro', 'once', [-180, 185], [-1, null], 675.99],
    ['anual, sin la fecha en que empezó: como «Tu plan»', 'repeating', [-180, 185], [null, 89], 675.99],
  ] as const)('cupón del 30 %% · %s', async (_n, duration, periodo, cuando, esperado) => {
    const hoy = Math.floor(Date.now() / 1000)
    const dia = (n: number | null) => (n === null ? null : hoy + n * 86400)
    const precio = periodo[1] - periodo[0] > 31 ? anual : { unit_amount: 115884, recurring: { interval: 'month', interval_count: 1 } }
    const { fila } = await leer(
      plan(),
      stripeDice({
        items: {
          data: [{ current_period_start: dia(periodo[0]), current_period_end: dia(periodo[1]), price: { product: 'prod_pro', ...precio } }],
        },
        discounts: [{ source: { coupon: { percent_off: 30, duration } }, start: dia(cuando[0]), end: dia(cuando[1]) }],
      }),
    )
    expect(fila).toMatchObject({ state: 'active', mrr: esperado })
  })

  it('el cupón viene en la misma lectura, de 5 s y sin reintentos', async () => {
    const retrieve = conFin()
    await leer(plan(), retrieve)
    expect(retrieve).toHaveBeenCalledWith(
      'sub_1',
      { expand: ['discounts.source.coupon.applies_to'] },
      { timeout: 5_000, maxNetworkRetries: 0 },
    )
    expect(retrieve).toHaveBeenCalledTimes(2) // la lista y el resumen, una cada uno
  })

  it.each([
    ['dos a la vez', { discounts: [...cupon({ percent_off: 10 }).discounts, ...cupon({ percent_off: 20 }).discounts] }],
    ['en otra moneda', cupon({ amount_off: 500, currency: 'usd' })],
    ['sin su detalle', { discounts: ['di_1'] }],
  ])('un descuento que no se entiende (%s): ilegible, nunca un número inventado', async (_n, over) => {
    const { fila, resumen } = await leer(plan(), conFin(over))
    expect(fila).toMatchObject({ mrr: 0, ilegible: true })
    expect(resumen).toMatchObject({ mrr: { total: 0 }, ilegibles: 1 })
    // En pausa ya se sabe que no se cobra: $0 legible.
    const enPausa = (await leer(plan(), conFin({ ...over, pause_collection: { behavior: 'void' } }))).fila
    expect(enPausa).toMatchObject({ mrr: 0 })
    expect(enPausa.ilegible).toBeUndefined()
  })

  it('Stripe afirma que esa suscripción no existe: eso sí es una respuesta, $0 y legible', async () => {
    const { fila } = await leer(plan(), jest.fn().mockRejectedValue({ code: 'resource_missing', statusCode: 404 }))
    expect(fila).toMatchObject({ state: 'active', mrr: 0 })
    expect(fila.ilegible).toBeUndefined()
  })
})

describe('getSubscriptionOverview', () => {
  it('aggregates counts + total MRR + trialsEndingSoon', async () => {
    prismaMock.venue.findMany.mockResolvedValue([
      venueRow(), // active, mrr 1158.84 (Stripe mock from beforeEach is per-describe; re-stub here)
    ])
    const Stripe = require('stripe')
    Stripe.prototype.subscriptions = {
      retrieve: jest.fn().mockResolvedValue({
        status: 'active',
        cancel_at_period_end: false,
        current_period_end: Math.floor(future.getTime() / 1000),
        items: { data: [{ price: { id: 'price_m', unit_amount: 115884, recurring: { interval: 'month', interval_count: 1 } } }] },
      }),
    }
    const ov = await getSubscriptionOverview()
    expect(ov.counts.active).toBe(1)
    expect(ov.counts.total).toBe(1)
    expect(ov.mrr).toEqual({ total: 1158.84, currency: 'MXN' })
  })

  it('annual subscription normalizes into MRR (annual/12)', async () => {
    prismaMock.venue.findMany.mockResolvedValue([
      venueRow({
        features: [
          {
            active: true,
            endDate: null,
            suspendedAt: null,
            gracePeriodEndsAt: null,
            stripeSubscriptionId: 'sub_y',
            stripePriceId: 'price_y',
            monthlyPrice: { toString: () => '0' },
          },
        ],
      }),
    ])
    const Stripe = require('stripe')
    Stripe.prototype.subscriptions = {
      retrieve: jest.fn().mockResolvedValue({
        status: 'active',
        cancel_at_period_end: false,
        current_period_end: Math.floor(future.getTime() / 1000),
        items: { data: [{ price: { id: 'price_y', unit_amount: 1158840, recurring: { interval: 'year', interval_count: 1 } } }] },
      }),
    }
    const ov = await getSubscriptionOverview()
    expect(ov.mrr.total).toBeCloseTo(965.7, 1)
  })
})

describe('getVenueSubscription', () => {
  beforeEach(() => {
    const Stripe = require('stripe')
    Stripe.prototype.subscriptions = {
      retrieve: jest.fn().mockResolvedValue({
        status: 'active',
        cancel_at_period_end: false,
        current_period_end: Math.floor(future.getTime() / 1000),
        items: { data: [{ price: { id: 'price_m', unit_amount: 115884, recurring: { interval: 'month', interval_count: 1 } } }] },
      }),
    }
  })

  it('maps a single venue using the same mapping as the list', async () => {
    prismaMock.venue.findFirst.mockResolvedValue(venueRow())
    const row = await getVenueSubscription('cven1')
    expect(row).toMatchObject({
      venueId: 'cven1',
      name: 'Lagree HQ',
      planTier: 'PRO',
      state: 'active',
      mrr: 1158.84,
      stripeSubscriptionId: 'sub_1',
      owner: { name: 'Ana Ruiz', email: 'ana@x.mx' },
    })
  })

  it('returns null when venue does not exist', async () => {
    prismaMock.venue.findFirst.mockResolvedValue(null)
    expect(await getVenueSubscription('nope')).toBeNull()
  })

  // 🔴 Real defect (2026-09-27): the pinned clover API carries the period end only on the item, so this read null
  // (and so did the MCP subscription_status tool, which reads this same mapping).
  it('🔴 currentPeriodEnd comes from the item when the subscription lacks it (clover API shape)', async () => {
    const endSec = Math.floor(future.getTime() / 1000)
    const Stripe = require('stripe')
    Stripe.prototype.subscriptions = {
      retrieve: jest.fn().mockResolvedValue({
        status: 'active',
        cancel_at_period_end: false,
        items: {
          data: [
            {
              current_period_end: endSec,
              price: { id: 'price_m', unit_amount: 115884, recurring: { interval: 'month', interval_count: 1 } },
            },
          ],
        },
      }),
    }
    prismaMock.venue.findFirst.mockResolvedValue(venueRow())

    const row = await getVenueSubscription('cven1')
    expect(row?.currentPeriodEnd).toBe(new Date(endSec * 1000).toISOString())
  })
})

describe('adjustVenuePlanEndDate', () => {
  // Fixed base so the +/- assertion is deterministic regardless of wall clock.
  const baseEnd = new Date('2026-06-30T00:00:00.000Z')

  beforeEach(() => {
    const Stripe = require('stripe')
    // DB-only plan (no Stripe sub) keeps mapping deterministic — state derived from endDate.
    Stripe.prototype.subscriptions = { retrieve: jest.fn() }
    prismaMock.$transaction.mockImplementation(async (callback: (tx: never) => Promise<unknown>) => callback(prismaMock as never))
    prismaMock.venue.findUnique.mockResolvedValue({ id: 'cven1' } as never)
    prismaMock.feature.findUnique.mockResolvedValue({ id: 'feature-pro', monthlyPrice: 1158.84 } as never)
  })

  function planVenueRow(endDate: Date | null) {
    return venueRow({
      features: [
        {
          active: true,
          endDate,
          suspendedAt: null,
          gracePeriodEndsAt: null,
          stripeSubscriptionId: null,
          stripePriceId: null,
          monthlyPrice: { toString: () => '1158.84' },
        },
      ],
    })
  }

  it('extends the plan by +N days and returns the updated row', async () => {
    prismaMock.venueFeature.findFirst.mockResolvedValue({ id: 'vf1', endDate: baseEnd })
    // R0: la vigencia se escribe condicionada al vínculo leído (updateMany), no por id a secas.
    prismaMock.venueFeature.updateMany.mockResolvedValue({ count: 1 } as never)
    // After the update, the single-venue fetch reflects the new endDate (+10d).
    const newEnd = new Date('2026-07-10T00:00:00.000Z')
    prismaMock.venue.findFirst.mockResolvedValue(planVenueRow(newEnd))

    const row = await adjustVenuePlanEndDate('cven1', 10, 'staff-1')

    expect(prismaMock.venueFeature.updateMany).toHaveBeenCalledWith({
      where: { id: 'vf1', stripeSubscriptionId: null },
      data: { endDate: newEnd },
    })
    expect(row?.trialEndsAt).toBe(newEnd.toISOString())
  })

  it('removes days with a negative delta', async () => {
    prismaMock.venueFeature.findFirst.mockResolvedValue({ id: 'vf1', endDate: baseEnd })
    // R0: la vigencia se escribe condicionada al vínculo leído (updateMany), no por id a secas.
    prismaMock.venueFeature.updateMany.mockResolvedValue({ count: 1 } as never)
    const newEnd = new Date('2026-06-23T00:00:00.000Z') // -7 days
    prismaMock.venue.findFirst.mockResolvedValue(planVenueRow(newEnd))

    await adjustVenuePlanEndDate('cven1', -7, 'staff-1')

    expect(prismaMock.venueFeature.updateMany).toHaveBeenCalledWith({
      where: { id: 'vf1', stripeSubscriptionId: null },
      data: { endDate: newEnd },
    })
  })

  it('falls back to now() as the base when endDate is null', async () => {
    prismaMock.venueFeature.findFirst.mockResolvedValue({ id: 'vf1', endDate: null })
    // R0: la vigencia se escribe condicionada al vínculo leído (updateMany), no por id a secas.
    prismaMock.venueFeature.updateMany.mockResolvedValue({ count: 1 } as never)
    prismaMock.venue.findFirst.mockResolvedValue(planVenueRow(new Date()))

    await adjustVenuePlanEndDate('cven1', 5, 'staff-1')

    const arg = prismaMock.venueFeature.updateMany.mock.calls[0][0]
    const days = Math.round((arg.data.endDate.getTime() - Date.now()) / 86400_000)
    expect(days).toBe(5)
  })

  it('throws BadRequestError when the venue has no PLAN_PRO feature', async () => {
    prismaMock.venueFeature.findFirst.mockResolvedValue(null)
    await expect(adjustVenuePlanEndDate('cven1', 10, 'staff-1')).rejects.toThrow('La sucursal no tiene un plan PLAN_PRO')
    expect(prismaMock.venueFeature.update).not.toHaveBeenCalled()
  })
})

describe('audited venue plan mutations', () => {
  function makeTx() {
    return {
      venue: {
        findUnique: jest.fn().mockResolvedValue({ id: 'cven1' }),
        findFirst: jest.fn().mockResolvedValue(venueRow()),
        update: jest.fn().mockResolvedValue({ id: 'cven1' }),
      },
      feature: { findUnique: jest.fn().mockResolvedValue({ id: 'feature-pro', monthlyPrice: 1158.84 }) },
      $queryRaw: jest.fn().mockResolvedValue([{}]),
      $executeRaw: jest.fn().mockResolvedValue(0),
      venueFeature: {
        findFirst: jest.fn().mockResolvedValue({ id: 'vf1', active: true, endDate: new Date('2026-06-30T00:00:00.000Z') }),
        // V5-A C2: activar lee las DOS filas de plan bajo el candado del negocio.
        findMany: jest.fn().mockResolvedValue([]),
        upsert: jest.fn().mockResolvedValue({ id: 'vf1' }),
        update: jest.fn().mockResolvedValue({ id: 'vf1' }),
        // R0: grant, desactivar y vigencia escriben condicionados al vínculo (updateMany).
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        create: jest.fn().mockResolvedValue({ id: 'vf1' }),
      },
      activityLog: { create: jest.fn().mockResolvedValue({ id: 'audit-1' }) },
      // C10: desactivar pregunta, con la misma transacción, si hay un contrato local vivo (aquí no).
      contratoLocal: { findFirst: jest.fn().mockResolvedValue(null) },
    }
  }

  it('uses the same transaction client for every plan mutation and its audit row', async () => {
    const cases = [
      { run: (actorId: string) => activateVenuePlan('cven1', actorId), action: 'SUPERADMIN_PLAN_ACTIVATED' },
      { run: (actorId: string) => deactivateVenuePlan('cven1', actorId), action: 'SUPERADMIN_PLAN_DEACTIVATED' },
      { run: (actorId: string) => grantVenuePlanTrial('cven1', 14, actorId), action: 'SUPERADMIN_PLAN_TRIAL_GRANTED' },
      { run: (actorId: string) => adjustVenuePlanEndDate('cven1', 5, actorId), action: 'SUPERADMIN_PLAN_ENDDATE_ADJUSTED' },
    ]

    for (const testCase of cases) {
      const tx = makeTx()
      prismaMock.$transaction.mockImplementationOnce(async (callback: (client: never) => Promise<unknown>) => callback(tx as never))

      await testCase.run(MASTER_ADMIN_PRINCIPAL_ID)

      expect(tx.activityLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          staffId: null,
          venueId: 'cven1',
          action: testCase.action,
          data: expect.objectContaining({ unknownStaffId: MASTER_ADMIN_PRINCIPAL_ID }),
        }),
      })
    }

    expect(prismaMock.venueFeature.upsert).not.toHaveBeenCalled()
    expect(prismaMock.venueFeature.update).not.toHaveBeenCalled()
    expect(prismaMock.activityLog.create).not.toHaveBeenCalled()
  })

  it('hz:e0fc2249:D3 · desactivar el plan recorta al equipo al tope de Gratis DESPUÉS de guardar el cambio', async () => {
    mockRecorte.mockReset().mockResolvedValue({ apagados: 2, espera: null })
    const tx = makeTx()
    prismaMock.$transaction.mockImplementationOnce(async (callback: (client: never) => Promise<unknown>) => callback(tx as never))

    await deactivateVenuePlan('cven1', 'staff-1')

    // En la MISMA transacción que apaga el plan, la marca «falta revisar el equipo»: si el recorte falla, la revisión de las 2:00 la ve.
    expect(tx.venue.update).toHaveBeenCalledWith({ where: { id: 'cven1' }, data: { revisarEquipoDesde: expect.any(Date) } })
    expect(mockRecorte).toHaveBeenCalledWith('cven1')
    expect(tx.activityLog.create.mock.invocationCallOrder[0]).toBeLessThan(mockRecorte.mock.invocationCallOrder[0])
  })

  it('hz:e0fc2249:D3 · desactivar una fila que ya estaba apagada no deja marca (Codex r6 #1)', async () => {
    const tx = makeTx()
    tx.venueFeature.findFirst.mockResolvedValue({ id: 'vf1', active: false, endDate: null })
    prismaMock.$transaction.mockImplementationOnce(async (callback: (client: never) => Promise<unknown>) => callback(tx as never))

    await deactivateVenuePlan('cven1', 'staff-1')

    expect(tx.venue.update).not.toHaveBeenCalled()
  })

  it('hz:e0fc2249:D3 · si el recorte falla, el plan ya quedó apagado: no truena (lo repite el trabajo de las 2:00)', async () => {
    mockRecorte.mockReset().mockRejectedValue(new Error('la base no contesta'))
    const tx = makeTx()
    prismaMock.$transaction.mockImplementationOnce(async (callback: (client: never) => Promise<unknown>) => callback(tx as never))

    await expect(deactivateVenuePlan('cven1', 'staff-1')).resolves.toBeDefined()
  })

  it('rejects the transaction when the audit write fails', async () => {
    const tx = makeTx()
    tx.activityLog.create.mockRejectedValueOnce(new Error('audit unavailable'))
    prismaMock.$transaction.mockImplementationOnce(async (callback: (client: never) => Promise<unknown>) => callback(tx as never))

    await expect(activateVenuePlan('cven1', 'staff-1')).rejects.toThrow('audit unavailable')

    expect(tx.venueFeature.create).toHaveBeenCalledTimes(1)
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1)
  })
})

/**
 * 🔴 Codex C2 (22-sep): las mutaciones de plan de superadmin no compartían el candado de la entrega, y «activar» hacía un
 * upsert que encendía la fila sin mirar el otro tier ni su vínculo: podía reactivar un plan que la entrega retiró o crear
 * dos planes a la vez.
 */
describe('🔴 C2: las mutaciones de plan de superadmin comparten el candado de la entrega', () => {
  const LEIDA = new Date('2026-09-20T00:00:00Z')
  function txCon(filas: unknown[]) {
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([{}]),
      $executeRaw: jest.fn().mockResolvedValue(0),
      venue: { findUnique: jest.fn().mockResolvedValue({ id: 'cven1' }), findFirst: jest.fn().mockResolvedValue(venueRow()) },
      feature: { findUnique: jest.fn().mockResolvedValue({ id: 'feature-pro', monthlyPrice: 1158.84 }) },
      venueFeature: {
        findFirst: jest.fn().mockResolvedValue({ id: 'vf1', endDate: null, stripeSubscriptionId: null }),
        findMany: jest.fn().mockResolvedValue(filas),
        upsert: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        create: jest.fn().mockResolvedValue({ id: 'vf1' }),
      },
      activityLog: { create: jest.fn().mockResolvedValue({ id: 'audit-1' }) },
    }
    prismaMock.$transaction.mockImplementationOnce(async (cb: (c: never) => Promise<unknown>) => cb(tx as never))
    return tx
  }

  it('toda mutación toma el candado del negocio ANTES de escribir', async () => {
    const tx = txCon([])

    await activateVenuePlan('cven1', 'staff-1')

    expect(tx.$queryRaw.mock.calls[0].slice(1)).toContain('stripe-obligaciones:cven1')
    expect((tx.$queryRaw.mock.calls[0][0] as string[]).join('?')).toMatch(/pg_advisory_xact_lock/)
    expect(tx.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(tx.venueFeature.create.mock.invocationCallOrder[0])
  })

  it('activar NO enciende una fila ligada a Stripe (su acceso lo decide el cobro): 409 y nada escrito', async () => {
    const tx = txCon([{ id: 'vf-pro', featureId: 'feature-pro', active: false, stripeSubscriptionId: 'sub_x', updatedAt: LEIDA }])

    await expect(activateVenuePlan('cven1', 'staff-1')).rejects.toMatchObject({ statusCode: 409, code: 'PLAN_LIGADO_A_STRIPE' })
    expect(tx.venueFeature.updateMany).not.toHaveBeenCalled()
    expect(tx.venueFeature.upsert).not.toHaveBeenCalled()
  })

  it('activar NO crea un segundo plan si el otro tier está activo o ligado: 409', async () => {
    const tx = txCon([{ id: 'vf-premium', featureId: 'feature-premium', active: true, stripeSubscriptionId: null, updatedAt: LEIDA }])

    await expect(activateVenuePlan('cven1', 'staff-1')).rejects.toMatchObject({ statusCode: 409, code: 'OTRO_PLAN_ACTIVO' })
    expect(tx.venueFeature.create).not.toHaveBeenCalled()
  })

  /**
   * 🔴 Codex R2 (ronda 2): la prueba gratis tomaba el candado pero sólo miraba PRO. Con PREMIUM activo, conceder una
   * prueba PRO dejaba los DOS planes vivos — y bastaba hacerlo en secuencia, sin ninguna carrera.
   */
  it('🔴 R2: conceder una prueba NO crea un segundo plan si el otro tier está activo: 409 y nada escrito', async () => {
    const tx = txCon([{ id: 'vf-premium', featureId: 'feature-premium', active: true, stripeSubscriptionId: null, updatedAt: LEIDA }])

    await expect(grantVenuePlanTrial('cven1', 14, 'staff-1')).rejects.toMatchObject({ statusCode: 409, code: 'OTRO_PLAN_ACTIVO' })
    expect(tx.venueFeature.updateMany).not.toHaveBeenCalled()
    expect(tx.venueFeature.create).not.toHaveBeenCalled()
  })

  it('🔴 R2: y tampoco si el otro tier sigue LIGADO a Stripe aunque su fila esté apagada', async () => {
    const tx = txCon([{ id: 'vf-premium', featureId: 'feature-premium', active: false, stripeSubscriptionId: 'sub_y', updatedAt: LEIDA }])

    await expect(grantVenuePlanTrial('cven1', 14, 'staff-1')).rejects.toMatchObject({ statusCode: 409, code: 'OTRO_PLAN_ACTIVO' })
    expect(tx.venueFeature.create).not.toHaveBeenCalled()
  })

  /**
   * 🔴 El camino que R0 dejó abierto A PROPÓSITO y que el guard de R2 no puede cerrar: la prueba SÍ se concede sobre un
   * vínculo MUERTO (suscripción cancelada), limpiándolo. Quien llama ya le preguntó a Stripe (`exigirSinObligacionViva`);
   * bloquearlo aquí por el solo hecho de que la columna tenga un id dejaría a ese negocio sin forma de recibir una prueba.
   */
  /**
   * 🔴 Codex ronda 3, hallazgo 12: el caso que junta las DOS condiciones. La fila propia tiene un vínculo muerto (la
   * excepción legítima que deja limpiarlo) Y el otro tier está activo. Antes, el primer choque tapaba al segundo y la
   * excepción se los saltaba los dos: quedaban PRO y PREMIUM vivos a la vez.
   */
  it('🔴 vínculo propio MUERTO + otro tier ACTIVO: el segundo choque sigue bloqueando', async () => {
    const tx = txCon([
      { id: 'vf-pro', featureId: 'feature-pro', active: false, stripeSubscriptionId: 'sub_cancelada', updatedAt: LEIDA },
      { id: 'vf-premium', featureId: 'feature-premium', active: true, stripeSubscriptionId: null, updatedAt: LEIDA },
    ])

    await expect(grantVenuePlanTrial('cven1', 14, 'staff-1')).rejects.toMatchObject({ statusCode: 409, code: 'OTRO_PLAN_ACTIVO' })
    expect(tx.venueFeature.updateMany).not.toHaveBeenCalled()
    expect(tx.venueFeature.create).not.toHaveBeenCalled()
  })

  it('🔴 la prueba SIGUE concediéndose sobre el vínculo MUERTO de su propia fila (lo limpia)', async () => {
    const tx = txCon([{ id: 'vf-pro', featureId: 'feature-pro', active: false, stripeSubscriptionId: 'sub_cancelada', updatedAt: LEIDA }])

    await grantVenuePlanTrial('cven1', 14, 'staff-1')

    expect(tx.venueFeature.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ active: true, stripeSubscriptionId: null }) }),
    )
  })

  it('la prueba sobre un negocio sin otro plan sigue concediéndose', async () => {
    const tx = txCon([])

    await grantVenuePlanTrial('cven1', 14, 'staff-1')

    expect(tx.venueFeature.updateMany.mock.calls.length + tx.venueFeature.create.mock.calls.length).toBeGreaterThan(0)
  })

  it('activar una fila propia SIN vínculo escribe con CAS (nunca upsert ciego) y limpia la cobranza', async () => {
    const tx = txCon([{ id: 'vf-pro', featureId: 'feature-pro', active: false, stripeSubscriptionId: null, updatedAt: LEIDA }])

    await activateVenuePlan('cven1', 'staff-1')

    expect(tx.venueFeature.upsert).not.toHaveBeenCalled()
    expect(tx.venueFeature.updateMany).toHaveBeenCalledWith({
      where: { id: 'vf-pro', updatedAt: LEIDA, stripeSubscriptionId: null },
      data: expect.objectContaining({ active: true, endDate: null, suspendedAt: null, gracePeriodEndsAt: null, paymentFailureCount: 0 }),
    })
  })
})

/**
 * 🔴 Codex R10 (ronda 2): superadmin mostraba `Venue.planTier`, que la entrega NO actualiza, en vez del tier de la fila
 * que de verdad administra. Tras un cambio de plan podía anunciar un plan que ya no respalda nadie.
 */
describe('🔴 R10: el tier que se muestra sale de la fila elegida', () => {
  beforeEach(() => {
    prismaMock.venue.count.mockResolvedValue(1 as never)
  })

  it('con una fila PREMIUM vigente, muestra PREMIUM aunque el venue diga PRO', async () => {
    prismaMock.venue.findMany.mockResolvedValue([
      venueRow({
        planTier: 'PRO',
        features: [
          {
            active: true,
            endDate: null,
            suspendedAt: null,
            gracePeriodEndsAt: null,
            stripeSubscriptionId: null,
            stripePriceId: null,
            monthlyPrice: { toString: () => '1999' },
            updatedAt: new Date('2026-09-20T00:00:00Z'),
            feature: { code: 'PLAN_PREMIUM' },
          },
        ],
      }),
    ] as never)

    const { items } = await getSubscriptionsForSuperadmin({ page: 1, pageSize: 25 })
    const [fila] = items
    expect(fila.planTier).toBe('PREMIUM')
  })

  it('sin ninguna fila de plan, cae al del venue (respaldo)', async () => {
    prismaMock.venue.findMany.mockResolvedValue([venueRow({ planTier: 'PRO', features: [] })] as never)

    const { items } = await getSubscriptionsForSuperadmin({ page: 1, pageSize: 25 })
    const [fila] = items
    expect(fila.planTier).toBe('PRO')
  })
})

describe('P2 (planes libres): Suscripciones reconoce el plan nuevo que manda', () => {
  const fin = new Date('2027-01-15T06:00:00Z')
  const plan = (planId: string, planName: string, tipo: string, fuente = 'LOCAL', baseTier = 'PRO') => ({
    fuente,
    tipo,
    contratoId: `c_${planId}`,
    planId,
    planName,
    baseTier,
    finDeCobertura: fin,
    finDelContrato: fin,
  })
  const basico = (tipo: string, fuente = 'LOCAL') => plan('BASICO_2', 'Básico', tipo, fuente)
  const cobro = (o: { intervalo?: string; importeCents?: number | null; estado?: string; tipo?: string } = {}) => ({
    tipo: o.tipo ?? 'SUSCRIPCION',
    id: 'c_BASICO_2',
    planId: 'BASICO_2',
    intervalo: o.intervalo ?? 'MONTHLY',
    importeCents: o.importeCents === undefined ? 57884 : o.importeCents,
    estado: o.estado ?? 'AL_DIA',
    // Como el estado común: una obligación siempre trae su fecha de cobro (o null si no se conoce).
    seCobraEl: fin,
  })
  /** El estado común de cada negocio, por su id (el lote). */
  const estados = (porNegocio: Record<string, unknown>, ilegibles: string[] = [], locales: Record<string, unknown[]> = {}) =>
    mockLote.mockImplementation(loteDe(porNegocio, ilegibles, locales))
  const conMarca = (id: string) => venueRow({ id, features: [], conContratosNuevos: true })
  let retrieve: jest.Mock
  beforeEach(() => {
    mockLote.mockReset().mockImplementation(loteDe())
    const Stripe = require('stripe')
    retrieve = jest.fn().mockResolvedValue({
      status: 'active',
      cancel_at_period_end: false,
      current_period_end: Math.floor(future.getTime() / 1000),
      items: { data: [{ price: { id: 'price_m', unit_amount: 115884, recurring: { interval: 'month', interval_count: 1 } } }] },
    })
    Stripe.prototype.subscriptions = { retrieve }
  })

  it('con tarjeta al corriente: su plan y su ingreso mensual (el anual entre 12); sin la suscripción clásica ni leer Stripe', async () => {
    prismaMock.venue.findMany.mockResolvedValue([conMarca('mensual'), conMarca('anual')])
    estados({
      mensual: { manda: basico('SUSCRIPCION', 'HIBRIDO'), obligacion: cobro() },
      anual: { manda: basico('SUSCRIPCION', 'HIBRIDO'), obligacion: cobro({ intervalo: 'YEARLY', importeCents: 578840 }) },
    })
    const { items } = await getSubscriptionsForSuperadmin({ page: 1, pageSize: 25 })
    const de = (id: string) => items.find(i => i.venueId === id)!
    expect(de('mensual')).toMatchObject({
      planTier: 'PRO',
      state: 'active',
      mrr: 578.84,
      currentPeriodEnd: fin.toISOString(),
      stripeSubscriptionId: null,
      planV2: { planId: 'BASICO_2', planName: 'Básico', origen: 'SUSCRIPCION' },
    })
    expect(de('anual').mrr).toBe(482.37)
    expect(retrieve).not.toHaveBeenCalled()
  })

  it.each(['SUSPENDED', 'ADMIN_SUSPENDED', 'CLOSED'])(
    'sucursal %s: su cobro está en pausa, $0; una que opera sin fecha todavía sí suma',
    async status => {
      prismaMock.venue.findMany.mockResolvedValue([
        { ...conMarca('suspendida'), status },
        { ...conMarca('sinPeriodo'), status: 'ACTIVE' },
      ])
      // Paga y su periodo aún no se entrega: tampoco trae fecha (`seCobraEl`), pero se le cobra.
      const sinFecha = { manda: basico('SUSCRIPCION', 'HIBRIDO'), obligacion: { ...cobro(), seCobraEl: null } }
      estados({ suspendida: sinFecha, sinPeriodo: sinFecha })
      const { items } = await getSubscriptionsForSuperadmin({ page: 1, pageSize: 25 })
      expect(items.map(i => [i.venueId, i.mrr])).toEqual([
        ['sinPeriodo', 578.84],
        ['suspendida', 0],
      ])
      expect(prismaMock.venue.findMany.mock.calls[0][0]).toMatchObject({ select: { status: true } })
    },
  )

  it('Codex r1 #1: lo que usa no es lo que se cobra (cancelado con días pagados, cortesía encima, renovación rechazada)', async () => {
    prismaMock.venue.findMany.mockResolvedValue([conMarca('cancelado'), conMarca('cortesia'), conMarca('rechazado')])
    estados({
      // Quitó la tarjeta: conserva sus días pagados y ya no se le cobra.
      cancelado: { manda: basico('SUSCRIPCION', 'HIBRIDO'), obligacion: null },
      // Paga Básico y le dieron una cortesía Premium: usa Premium, se le cobra Básico.
      cortesia: { manda: plan('PREMIUM', 'Premium', 'CORTESIA', 'LOCAL', 'PREMIUM'), obligacion: cobro() },
      // El banco rechazó la renovación: sigue en sus 3 días.
      rechazado: { manda: basico('SUSCRIPCION', 'HIBRIDO'), obligacion: cobro({ estado: 'FALLO' }) },
    })
    const { items } = await getSubscriptionsForSuperadmin({ page: 1, pageSize: 25 })
    const de = (id: string) => items.find(i => i.venueId === id)!
    expect(de('cancelado')).toMatchObject({ state: 'canceling', mrr: 0 })
    expect(de('cortesia')).toMatchObject({ state: 'active', mrr: 578.84, planTier: 'PREMIUM', planV2: { origen: 'CORTESIA' } })
    expect(de('rechazado')).toMatchObject({ state: 'past_due', mrr: 0 })
  })

  it('prueba, prepago, cortesía y la tarjeta guardada para el vencimiento: salen como tales y NO suman al ingreso mensual', async () => {
    prismaMock.venue.findMany.mockResolvedValue([conMarca('prueba'), conMarca('prepago'), conMarca('cortesia'), conMarca('apunte')])
    estados({
      prueba: { manda: basico('PRUEBA'), obligacion: null },
      prepago: { manda: basico('PREPAGO'), obligacion: null },
      cortesia: { manda: basico('CORTESIA'), obligacion: null },
      apunte: { manda: basico('PRUEBA'), obligacion: cobro({ tipo: 'APUNTE' }) },
    })
    const { items } = await getSubscriptionsForSuperadmin({ page: 1, pageSize: 25 })
    const de = (id: string) => items.find(i => i.venueId === id)!
    expect(de('prueba')).toMatchObject({ state: 'trial', trialEndsAt: fin.toISOString(), mrr: 0, planV2: { origen: 'PRUEBA' } })
    expect(de('prepago')).toMatchObject({ state: 'active', mrr: 0, planV2: { origen: 'PREPAGO' } })
    expect(de('cortesia')).toMatchObject({ state: 'active', mrr: 0, planV2: { origen: 'CORTESIA' } })
    expect(de('apunte')).toMatchObject({ state: 'trial', mrr: 0 })
    expect((await getSubscriptionOverview()).mrr.total).toBe(0)
  })

  it('sin la marca del negocio no se pregunta por contratos nuevos (hoy, todos): la fila sale como siempre', async () => {
    prismaMock.venue.findMany.mockResolvedValue([venueRow({ id: 'a' }), venueRow({ id: 'b' }), venueRow({ id: 'c' })])
    const { items } = await getSubscriptionsForSuperadmin({ page: 1, pageSize: 25 })
    expect(mockLote).not.toHaveBeenCalled()
    expect(items.every(i => i.planV2 === undefined && i.mrr === 1158.84)).toBe(true)
  })

  it('con la marca pero sin plan nuevo que mande: lo clásico de siempre; si el lote entero falla, las filas salen ilegibles (clásicas, sin contar)', async () => {
    prismaMock.venue.findMany.mockResolvedValue([venueRow({ id: 'a', conContratosNuevos: true })])
    expect((await getSubscriptionsForSuperadmin({ page: 1, pageSize: 25 })).items[0]).toMatchObject({ state: 'active', mrr: 1158.84 })
    expect(mockLote).toHaveBeenCalledWith(['a'], expect.any(Date))
    mockLote.mockRejectedValue(new Error('base caída'))
    const [fila] = (await getSubscriptionsForSuperadmin({ page: 1, pageSize: 25 })).items
    // Codex código r1 #4: una fila ilegible no afirma ingreso (mrr 0) y se marca; la pantalla la pinta «No se pudo leer».
    expect(fila).toMatchObject({ mrr: 0, ilegible: true })
    expect(fila.planV2).toBeUndefined()
  })

  it('Codex r2 #1: «Renovación» es el próximo cobro (el Básico en 3 días), no el fin de la cortesía; COBRANDO suma como lo clásico', async () => {
    const enTres = new Date('2027-01-03T06:00:00Z')
    prismaMock.venue.findMany.mockResolvedValue([conMarca('cortesia'), conMarca('cobrando'), conMarca('cancelado')])
    estados({
      cortesia: {
        manda: plan('PREMIUM', 'Premium', 'CORTESIA', 'LOCAL', 'PREMIUM'),
        obligacion: { ...cobro(), seCobraEl: enTres },
      },
      cobrando: { manda: basico('SUSCRIPCION', 'HIBRIDO'), obligacion: { ...cobro({ estado: 'COBRANDO' }), seCobraEl: enTres } },
      cancelado: { manda: basico('SUSCRIPCION', 'HIBRIDO'), obligacion: null },
    })
    const { items } = await getSubscriptionsForSuperadmin({ page: 1, pageSize: 25 })
    const de = (id: string) => items.find(i => i.venueId === id)!
    expect(de('cortesia').currentPeriodEnd).toBe(enTres.toISOString())
    expect(de('cobrando')).toMatchObject({ state: 'active', mrr: 578.84, currentPeriodEnd: enTres.toISOString() })
    expect(de('cancelado').currentPeriodEnd).toBe(fin.toISOString())
  })

  it('Codex r3 #1: con un cobro de fecha desconocida (seCobraEl null), «Renovación» queda vacía; nunca el fin de la cortesía', async () => {
    prismaMock.venue.findMany.mockResolvedValue([conMarca('cortesia')])
    estados({
      cortesia: { manda: plan('PREMIUM', 'Premium', 'CORTESIA', 'LOCAL', 'PREMIUM'), obligacion: { ...cobro(), seCobraEl: null } },
    })
    const [fila] = (await getSubscriptionsForSuperadmin({ page: 1, pageSize: 25 })).items
    expect(fila.currentPeriodEnd).toBeNull()
    expect(fila.planV2).toMatchObject({ planId: 'PREMIUM', origen: 'CORTESIA' })
  })

  // B4 (plan v2 #7, Codex código r2 #5): «Renovación» sale sólo de lo que se cobra, también al ordenar.
  it('ordenar por «Renovación» usa la fecha del cobro, nunca el fin de lo que usa; sin cobro o sin fecha, al final en los dos sentidos', async () => {
    const dia = (n: number) => new Date(Date.UTC(2027, 0, n, 6))
    prismaMock.venue.findMany.mockResolvedValue(['cortesiaSola', 'cobraEl10', 'cobraEl5', 'sinFecha'].map(conMarca))
    estados({
      cortesiaSola: { manda: { ...basico('CORTESIA'), finDeCobertura: dia(1) }, obligacion: null },
      cobraEl10: { manda: basico('SUSCRIPCION', 'HIBRIDO'), obligacion: { ...cobro(), seCobraEl: dia(10) } },
      // Usa una cortesía Premium hasta el 20; lo que se le cobra es su Básico, el 5.
      cobraEl5: {
        manda: { ...plan('PREMIUM', 'Premium', 'CORTESIA', 'LOCAL', 'PREMIUM'), finDeCobertura: dia(20) },
        obligacion: { ...cobro(), seCobraEl: dia(5) },
      },
      sinFecha: { manda: basico('SUSCRIPCION', 'HIBRIDO'), obligacion: { ...cobro(), seCobraEl: null } },
    })
    const orden = async (dir: 'asc' | 'desc') =>
      (await getSubscriptionsForSuperadmin({ page: 1, pageSize: 25, sort: 'renewal', dir })).items.map(i => i.venueId)
    expect(await orden('asc')).toEqual(['cobraEl5', 'cobraEl10', 'cortesiaSola', 'sinFecha'])
    expect(await orden('desc')).toEqual(['cobraEl10', 'cobraEl5', 'cortesiaSola', 'sinFecha'])
  })

  it.each(['plan', 'state', 'mrr', 'renewal'] as const)('una fila ilegible va al final al ordenar por %s: no afirma nada', async sort => {
    // Su fila clásica trae plan, estado y fecha de Stripe: aun así no compite con las que sí se leyeron.
    prismaMock.venue.findMany.mockResolvedValue([venueRow({ id: 'ilegible', conContratosNuevos: true }), conMarca('legible')])
    estados({ legible: { manda: basico('SUSCRIPCION', 'HIBRIDO'), obligacion: cobro() } }, ['ilegible'])
    for (const dir of ['asc', 'desc'] as const) {
      const { items } = await getSubscriptionsForSuperadmin({ page: 1, pageSize: 25, sort, dir })
      expect(items.map(i => i.venueId)).toEqual(['legible', 'ilegible'])
    }
  })

  it('Codex r3 #2: el fin de la prueba es el de SU contrato (5 días), no el de la cortesía encimada (20 días)', async () => {
    const enCinco = new Date('2026-12-25T06:00:00Z')
    const enVeinte = new Date('2027-01-09T06:00:00Z')
    prismaMock.venue.findMany.mockResolvedValue([conMarca('prueba')])
    estados({
      prueba: {
        manda: { ...plan('PREMIUM', 'Premium', 'PRUEBA', 'LOCAL', 'PREMIUM'), finDeCobertura: enVeinte, finDelContrato: enCinco },
        obligacion: null,
      },
    })
    const [fila] = (await getSubscriptionsForSuperadmin({ page: 1, pageSize: 25 })).items
    expect(fila).toMatchObject({ state: 'trial', trialEndsAt: enCinco.toISOString(), currentPeriodEnd: enVeinte.toISOString() })
  })

  it('Codex r2 #2: una suscripción v2 que todavía cobra sin cobertura (periodo reembolsado) no desaparece', async () => {
    prismaMock.venue.findMany.mockResolvedValue([conMarca('reembolsado')])
    estados({
      reembolsado: {
        manda: { ...plan('FREE', 'Gratis', null as unknown as string, 'NINGUNO', 'FREE'), finDeCobertura: null },
        obligacion: cobro(),
      },
    })
    const [fila] = (await getSubscriptionsForSuperadmin({ page: 1, pageSize: 25 })).items
    expect(fila).toMatchObject({ planTier: 'GRATIS', state: 'active', mrr: 578.84, stripeSubscriptionId: null })
    expect(retrieve).not.toHaveBeenCalled()
  })

  it('B4 T2: UNA lectura del lote para todos los negocios con la marca, y uno ilegible no se lleva a los demás ni cuenta', async () => {
    const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g']
    prismaMock.venue.findMany.mockResolvedValue(ids.map(conMarca))
    estados(Object.fromEntries(ids.map(id => [id, { manda: basico('PREPAGO'), obligacion: null }])), ['c'])
    const { items } = await getSubscriptionsForSuperadmin({ page: 1, pageSize: 25 })
    expect(mockLote).toHaveBeenCalledTimes(1)
    expect(mockLote).toHaveBeenCalledWith(ids, expect.any(Date))
    expect(items.filter(i => i.planV2?.origen === 'PREPAGO').map(i => i.venueId)).toEqual(['a', 'b', 'd', 'e', 'f', 'g'])
    const c = items.find(i => i.venueId === 'c')!
    expect(c.ilegible).toBe(true)
    expect(c.planV2).toBeUndefined()
    const resumen = await getSubscriptionOverview()
    expect(resumen.ilegibles).toBe(1)
    expect(resumen.counts.total).toBe(6)
    expect(resumen.counts.active).toBe(6)
  })

  it('B4 H7: sin contrato que dé acceso (suscripción que sigue cobrando tras un reembolso) el origen es SIN_ACCESO y la obligación sigue', async () => {
    prismaMock.venue.findMany.mockResolvedValue([conMarca('reembolsado')])
    estados({
      reembolsado: {
        manda: { ...plan('FREE', 'Gratis', null as unknown as string, 'NINGUNO', 'FREE'), contratoId: null, finDeCobertura: null },
        obligacion: cobro(),
      },
    })
    const [fila] = (await getSubscriptionsForSuperadmin({ page: 1, pageSize: 25 })).items
    expect(fila.planV2).toMatchObject({ planId: 'FREE', origen: 'SIN_ACCESO' })
    expect(fila.obligacion).toMatchObject({ tipo: 'SUSCRIPCION', planId: 'BASICO_2', importe: 578.84, estado: 'AL_DIA' })
  })

  it('B4: usa un plan clásico y se le cobra uno nuevo: la fila dice el clásico (sin planV2) y la renovación es la del nuevo', async () => {
    prismaMock.venue.findMany.mockResolvedValue([conMarca('proRegalado')])
    estados({
      proRegalado: {
        manda: { ...plan('PRO', 'Pro', null as unknown as string, 'CLASICO', 'PRO'), contratoId: null, finDeCobertura: null },
        obligacion: cobro(),
      },
    })
    const [fila] = (await getSubscriptionsForSuperadmin({ page: 1, pageSize: 25 })).items
    expect(fila.planV2).toBeUndefined()
    expect(fila).toMatchObject({ planTier: 'PRO', state: 'active', mrr: 578.84, currentPeriodEnd: fin.toISOString() })
    expect(fila.obligacion).toMatchObject({ planId: 'BASICO_2', importe: 578.84, seCobraEl: fin.toISOString() })
  })

  it('B4 T2a: lo que usa y lo que se cobra son campos distintos (cortesía Premium sobre un Básico con tarjeta vs. cortesía sola)', async () => {
    prismaMock.venue.findMany.mockResolvedValue([conMarca('conTarjeta'), conMarca('sola')])
    const cortesia = plan('PREMIUM', 'Premium', 'CORTESIA', 'LOCAL', 'PREMIUM')
    estados({
      conTarjeta: {
        manda: cortesia,
        obligacion: { ...cobro(), hasta: new Date('2027-01-18T06:00:00Z'), stripeSubscriptionId: 'sub_secreta' },
      },
      sola: { manda: cortesia, obligacion: null },
    })
    const { items } = await getSubscriptionsForSuperadmin({ page: 1, pageSize: 25 })
    const de = (id: string) => items.find(i => i.venueId === id)!
    expect(de('conTarjeta').planV2).toMatchObject({
      planId: 'PREMIUM',
      origen: 'CORTESIA',
      contratoId: 'c_PREMIUM',
      endsAt: fin.toISOString(),
    })
    expect(de('sola').planV2).toEqual(de('conTarjeta').planV2)
    expect(de('sola').obligacion).toBeNull()
    // Lista explícita: nada de ids de Stripe, apuntes ni tarjeta.
    expect(de('conTarjeta').obligacion).toEqual({
      tipo: 'SUSCRIPCION',
      planId: 'BASICO_2',
      planName: expect.any(String),
      importe: 578.84,
      intervalo: 'MONTHLY',
      estado: 'AL_DIA',
      seCobraEl: fin.toISOString(),
      hasta: '2027-01-18T06:00:00.000Z',
    })
    expect(JSON.stringify(de('conTarjeta'))).not.toContain('sub_secreta')
  })

  // Los contratos de «Corregir fin», de la misma lectura con la que se decidió el plan (Codex código r3 H1).
  const contrato = (id: string, o: Record<string, unknown> = {}) => ({
    id,
    tipo: 'CORTESIA',
    planId: 'BASICO_2',
    startsAt: new Date('2026-12-10T06:00:00Z'),
    endsAt: fin,
    revision: 1,
    ...o,
  })

  it('B4 H4: una cortesía bajo un plan clásico (y un prepago futuro) salen en contratosLocales, aunque ninguno mande; la prórroga no se corrige', async () => {
    prismaMock.venue.findMany.mockResolvedValue([conMarca('bajoClasico')])
    const inicio = new Date('2027-02-01T06:00:00Z')
    // Manda el CLASICO, sin cobro.
    estados({}, [], {
      bajoClasico: [
        contrato('cl1', { revision: 4 }),
        contrato('cl2', { tipo: 'PREPAGO', startsAt: inicio, endsAt: new Date('2027-03-01T06:00:00Z') }),
        contrato('cl3', { tipo: 'PRORROGA', startsAt: fin, endsAt: inicio }),
      ],
    })
    const [fila] = (await getSubscriptionsForSuperadmin({ page: 1, pageSize: 25 })).items
    expect(fila.planV2).toBeUndefined()
    expect(fila.contratosLocales?.map(c => [c.contratoId, c.tipo, c.revision, c.puedeCorregir])).toEqual([
      ['cl1', 'CORTESIA', 4, true],
      ['cl2', 'PREPAGO', 1, true],
      ['cl3', 'PRORROGA', 1, false],
    ])
    expect(fila.contratosLocales?.[1]).toMatchObject({ startsAt: inicio.toISOString(), planId: 'BASICO_2' })
  })

  it('Codex código r3 H1: 61 contratos salen todos, solo y acompañado, sin volver a leerlos; un ilegible no enseña ninguno', async () => {
    const deB = Array.from({ length: 61 }, (_, i) => contrato(`b${i}`))
    const deEllas = { a: [contrato('a0')], b: deB }
    const cuantos = async (ids: string[], ilegibles: string[] = []) => {
      prismaMock.venue.findMany.mockResolvedValue(ids.map(conMarca))
      estados({ a: { manda: basico('PREPAGO'), obligacion: null } }, ilegibles, deEllas)
      const { items } = await getSubscriptionsForSuperadmin({ page: 1, pageSize: 25 })
      return Object.fromEntries(items.map(i => [i.venueId, i.contratosLocales?.length ?? 0]))
    }
    expect(await cuantos(['b'])).toEqual({ b: 61 })
    expect(await cuantos(['a', 'b'])).toEqual({ a: 1, b: 61 })
    expect(await cuantos(['a', 'b'], ['b'])).toEqual({ a: 1, b: 0 })
    expect(prismaMock.contratoLocal.findMany).not.toHaveBeenCalled()
  })

  it('Codex r3 #4: getVenueSubscriptions (MCP, todas sus sucursales) lee las filas UNA vez y el estado común UNA vez', async () => {
    const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g']
    prismaMock.venue.findMany.mockResolvedValue([...ids].reverse().map(conMarca))
    estados(Object.fromEntries(ids.map(id => [id, { manda: basico('PREPAGO'), obligacion: null }])))
    const filas = await getVenueSubscriptions(ids)
    expect(prismaMock.venue.findMany).toHaveBeenCalledTimes(1)
    expect(prismaMock.venue.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: { in: ids } }, take: ids.length }))
    expect(mockLote).toHaveBeenCalledTimes(1)
    // En el orden pedido, sin las que no existen.
    expect(filas.map(f => f.venueId)).toEqual(ids)
    expect(await getVenueSubscriptions([])).toEqual([])
  })

  it('getVenueSubscription (MCP subscription_status) usa la misma regla', async () => {
    prismaMock.venue.findFirst.mockResolvedValue(conMarca('prepago'))
    estados({ prepago: { manda: basico('PREPAGO'), obligacion: null } })
    expect(await getVenueSubscription('prepago')).toMatchObject({
      state: 'active',
      mrr: 0,
      planV2: { planName: 'Básico', origen: 'PREPAGO' },
    })
  })
})
