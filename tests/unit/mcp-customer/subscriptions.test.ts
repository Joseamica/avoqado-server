import type { ObligacionDeCobro } from '@/services/planesLibres/planQueManda'
import type { SuperadminVenueSubscription, SubscriptionState } from '@/services/superadmin/subscription.service'

// The tool module imports the superadmin subscription service, which at module-eval
// constructs a Stripe client and pulls in the heavy basePlan graph. Mock it so this
// pure-helper test stays fast and isolated (mirrors how tools.test.ts mocks access.service).
jest.mock('@/services/superadmin/subscription.service', () => ({
  getVenueSubscription: jest.fn(),
  getVenueSubscriptions: jest.fn(),
}))
// The guard (imported transitively) drags in access.service; the pure fn doesn't use it.
jest.mock('@/services/access/access.service', () => ({
  hasPermission: () => true,
  getUserAccess: jest.fn(),
  createAccessCache: jest.fn(() => ({})),
}))

import { getVenueSubscriptions } from '@/services/superadmin/subscription.service'
import { registerSubscriptionTools, summarizeSubscriptions } from '../../../src/mcp/tools/subscriptions'

const row = (state: SubscriptionState, mrr: number, i = 0): SuperadminVenueSubscription => ({
  venueId: `v${i}`,
  name: `V${i}`,
  slug: `v${i}`,
  planTier: 'PRO',
  state,
  trialEndsAt: null,
  currentPeriodEnd: null,
  mrr,
  stripeSubscriptionId: null,
  owner: { name: null, email: null },
})

describe('summarizeSubscriptions', () => {
  it('empty venue list -> fully zeroed overview, MXN', () => {
    expect(summarizeSubscriptions([])).toEqual({
      counts: { active: 0, trial: 0, canceling: 0, past_due: 0, suspended: 0, canceled: 0, none: 0, total: 0 },
      mrrTotal: 0,
      currency: 'MXN',
      ilegibles: 0,
    })
  })

  it('B4: una sucursal ilegible no cuenta en ningún estado ni en el ingreso; se dice aparte', () => {
    const s = summarizeSubscriptions([row('active', 500, 0), { ...row('active', 900, 1), ilegible: true }])
    expect(s.counts.active).toBe(1)
    expect(s.counts.total).toBe(1)
    expect(s.mrrTotal).toBe(500)
    expect(s.ilegibles).toBe(1)
  })

  it('mixed states -> correct per-state counts + summed MRR', () => {
    const rows = [
      row('active', 1158.84, 0),
      row('active', 965.7, 1),
      row('trial', 0, 2),
      row('canceling', 500, 3),
      row('past_due', 0, 4),
      row('suspended', 0, 5),
      row('canceled', 0, 6),
      row('none', 0, 7),
    ]
    const s = summarizeSubscriptions(rows)

    expect(s.counts).toEqual({
      active: 2,
      trial: 1,
      canceling: 1,
      past_due: 1,
      suspended: 1,
      canceled: 1,
      none: 1,
      total: 8,
    })
    // 1158.84 + 965.70 + 500 = 2624.54, rounded to cents
    expect(s.mrrTotal).toBe(2624.54)
    expect(s.currency).toBe('MXN')
  })

  it('rounds floating-point MRR drift to cents', () => {
    const s = summarizeSubscriptions([row('active', 0.1, 0), row('active', 0.2, 1)])
    expect(s.mrrTotal).toBe(0.3) // not 0.30000000000000004
    expect(s.counts.active).toBe(2)
    expect(s.counts.total).toBe(2)
  })
})

describe('subscription_status', () => {
  const registrada = () => {
    const tool = jest.fn()
    registerSubscriptionTools({ tool } as never, { allowedVenueIds: ['v0'], perVenueAccess: new Map([['v0', {}]]) } as never)
    return tool.mock.calls[0]
  }
  const contesta = async (filas: object[]) => {
    ;(getVenueSubscriptions as jest.Mock).mockResolvedValue(filas)
    const handler = registrada()[3] as (a: object) => Promise<{ content: { text: string }[] }>
    return JSON.parse((await handler({})).content[0].text)
  }

  it('B4: al cliente no le llega lo que sólo sirve para «Corregir fin» del SUPERADMIN (contratos, su revisión, «se puede corregir»)', async () => {
    const contrato = { contratoId: 'cl1', tipo: 'PREPAGO', planId: 'PRO', planName: 'Pro', revision: 3, puedeCorregir: true }
    const salida = await contesta([{ ...row('active', 500), contratosLocales: [contrato] }])
    expect(salida.venues).toEqual([row('active', 500)])
  })

  it('B4 (Codex código r3 H7): una sucursal ilegible sale sin datos de plan: los clásicos que trae no dicen cuál tiene', async () => {
    const salida = await contesta([{ ...row('active', 0), currentPeriodEnd: '2027-01-15T06:00:00.000Z', ilegible: true }])
    const sinDatos = { planTier: null, state: null, trialEndsAt: null, currentPeriodEnd: null, mrr: null, stripeSubscriptionId: null }
    expect(salida.venues).toEqual([
      { venueId: 'v0', name: 'V0', slug: 'v0', owner: { name: null, email: null }, ...sinDatos, ilegible: true },
    ])
    expect(salida.overview).toMatchObject({ ilegibles: 1, mrrTotal: 0, counts: { active: 0, total: 0 } })
  })

  it('B4: a una sucursal ilegible no le falta ninguno de los campos que trae siempre una normal', async () => {
    const [ilegible] = (await contesta([{ ...row('active', 0), ilegible: true }])).venues
    expect(Object.keys(ilegible)).toEqual(expect.arrayContaining(Object.keys(row('active', 0))))
  })

  // Codex código r4 y r5 H7: los datos no dicen POR QUÉ no se cobró ni cuándo se queda sin acceso; decirlo aquí le miente a la dueña.
  it('su descripción define cada tipo y estado del cobro, sin causas, sin prometer un cobro y sin decir cuándo pierde el acceso', () => {
    const texto = registrada()[1] as string
    // Tipado con el producto: un tipo o estado nuevo no compila aquí hasta definirlo.
    const tipos: Record<ObligacionDeCobro['tipo'], string> = {
      SUSCRIPCION: 'SUSCRIPCION = through a card subscription',
      APUNTE: 'APUNTE = a saved card for when the days already paid or granted run out',
    }
    const noSeCobro = 'FALLO and REVISAR = not charged, send the owner to «Tu plan»'
    const estados: Record<ObligacionDeCobro['estado'], string> = {
      AL_DIA: 'AL_DIA = none of the others',
      COBRANDO: 'COBRANDO = as far as Avoqado knows neither paid nor failed, which does not mean that a charge is under way',
      FALLO: noSeCobro,
      REVISAR: noSeCobro,
    }
    for (const definicion of [...Object.values(tipos), ...Object.values(estados)]) expect(texto).toContain(definicion)
    expect(texto).toMatch(
      /they do not tell why a charge did not go through, do not guarantee a future one and do not tell the day access ends/,
    )
    expect(texto).toMatch(/seCobraEl.*already be in the past/)
    // Una suscripción que sigue cobrando tras un reembolso sale `active` sin dar acceso.
    expect(texto).toMatch(/SIN_ACCESO = no newer plan gives access right now, whatever state says/)
    // Codex código r6 H7: una frase falsa AGREGADA pasaba en verde. El texto completo, palabra por palabra: para cambiarlo hay que
    // comprobar cada afirmación contra el código (`decidirCobro`), también «falló la renovación y luego se devolvió el periodo anterior».
    expect(texto).toBe(
      "PLAN_PRO base-subscription status for your venues (or one venue). Returns each venue's plan state (trial/active/canceling/past_due/suspended/canceled/none), trial-end or renewal date, mrr (what Stripe charges per month today for the classic plan, discount included and a yearly one divided by 12: 0 when Stripe charges nothing today, for example in a trial, a plan turned on by hand, a paused or failed charge or a canceled plan. A plan turned on by hand can be a courtesy or be paid to Avoqado by bank transfer, which is not shown here, so 0 does not mean that it is free; get_venue_plan_status has the price of a Stripe subscription or a contract), and a roll-up of how many of your venues are in each state plus total MRR. Pass venueId to focus one venue (must be in your scope); omit for all your venues. When a venue is on one of the newer plans (e.g. Básico), planV2 is the plan it USES today: its name, where it comes from (SUSCRIPCION = card subscription, maybe already cancelled and only using up its paid days; PRUEBA = trial; PREPAGO = paid by transfer; CORTESIA = courtesy; PRORROGA = extension; SIN_ACCESO = no newer plan gives access right now, whatever state says) and endsAt, the end of that period: if nothing renews it, the first instant without that plan, so when it falls at midnight in the venue's time zone (it comes in UTC; list_my_venues and venue_profile give the time zone) the last day with it is the day before (a few days of grace or another plan may follow). `obligacion` is what the owner authorized to charge to a card, separate from the plan in use (a courtesy can sit on top of a card-paid plan): its plan, the amount in pesos, `tipo` (SUSCRIPCION = through a card subscription; APUNTE = a saved card for when the days already paid or granted run out), `seCobraEl` (the date it is due, which can already be in the past), `hasta` (the deadline for that payment) and `estado` (AL_DIA = none of the others; COBRANDO = as far as Avoqado knows neither paid nor failed, which does not mean that a charge is under way; FALLO and REVISAR = not charged, send the owner to «Tu plan»). The amount and the dates are null when unknown. Say only what these fields say: they do not tell why a charge did not go through, do not guarantee a future one and do not tell the day access ends. If `obligacion` is null, no charge is scheduled for a newer plan (features bought separately are billed on their own and are not shown here). currentPeriodEnd is the date of that charge or, without one, the end of the uninterrupted time already paid or granted; it is null when only an extension gives access (see planV2.endsAt). Of the newer plans, monthly revenue counts only a SUSCRIPCION in AL_DIA or COBRANDO (a yearly one divided by 12). A venue without planV2 uses the classic plan in planTier, or none. Without planV2 and obligacion, its charge is the classic one: state, currentPeriodEnd and mrr. Venues whose state could not be read with certainty come with ilegible:true and no plan data, and are counted apart (ilegibles), never in a state or in the revenue.",
    )
  })

  it('su descripción dice qué fecha queda vacía con una prórroga sola y qué suma al ingreso', () => {
    const texto = registrada()[1] as string
    expect(texto).toMatch(/currentPeriodEnd.*null when only an extension gives access/)
    expect(texto).toMatch(/monthly revenue counts only a SUSCRIPCION in AL_DIA or COBRANDO/)
  })

  it('su descripción no deja leer un negocio clásico como «sin cobro» ni fuera del ingreso: esas reglas son de los planes nuevos', () => {
    const texto = registrada()[1] as string
    expect(texto).toMatch(/Without planV2 and obligacion, its charge is the classic one/)
    expect(texto).toMatch(/Of the newer plans, monthly revenue counts only/)
  })
})
