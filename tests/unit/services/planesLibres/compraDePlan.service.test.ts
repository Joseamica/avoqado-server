/**
 * Planes libres E2: las reglas de `compraDePlan.service.ts` que no necesitan la compra híbrida entera, y la identidad comercial de un
 * contrato v2 (un PLAN por su id, con sus funciones congeladas). La cotización y la aceptación de punta a punta están en
 * `tests/unit/services/launchCampaigns/hybridPurchase.planV2.test.ts`.
 */
import { prismaMock } from '@tests/__helpers__/setup'

let mockListos = true
jest.mock('@/services/billing/planesLibresListos', () => ({
  ...jest.requireActual('@/services/billing/planesLibresListos'),
  get PLANES_LIBRES_LISTOS() {
    return mockListos
  },
}))
const mockRetrieve = jest.fn()
const mockList = jest.fn()
jest.mock('@/services/stripe.service', () => ({
  ...jest.requireActual('@/services/stripe.service'),
  stripe: {
    subscriptionSchedules: { retrieve: jest.fn() },
    subscriptions: { retrieve: (...a: unknown[]) => mockRetrieve(...a), list: (...a: unknown[]) => mockList(...a) },
  },
}))
jest.mock('stripe')
const mockPagados = jest.fn()
jest.mock('@/services/planesLibres/planQueManda', () => ({
  ...jest.requireActual('@/services/planesLibres/planQueManda'),
  pagadoPorAdelantado: (...a: unknown[]) => mockPagados(...a),
}))

import { REPARTOS_V1, codigosDelPlan, loQueDaElContrato } from '@/services/access/repartoDePlanes'
import { inventarioDeObligaciones } from '@/services/access/inventarioDeObligaciones'
import { evaluarCompatibilidad } from '@/services/access/obligacionesDeCobro'
import { elPlanConcede } from '@/services/access/basePlan.service'
import { exigirQueSeCobreHoy, puedeComprarOtroPlan, suscripcionQueReemplaza } from '@/services/planesLibres/compraDePlan.service'

const ahora = new Date('2027-01-10T18:00:00.000Z')

describe('E2 · la identidad comercial de un contrato v2', () => {
  const paginado = (subs: unknown[]) => ({
    autoPagingEach: async (cb: (s: any) => unknown) => {
      for (const s of subs) if ((await cb(s)) === false) return
    },
  })
  const suscripcion = {
    id: 'sub_h',
    status: 'active',
    customer: 'cus_1',
    items: { data: [{ id: 'si_h', quantity: 1, price: { id: 'price_h', product: 'prod_h', lookup_key: null } }] },
  }

  beforeEach(() => {
    mockRetrieve.mockReset().mockResolvedValue(suscripcion)
    mockList.mockReset().mockReturnValue(paginado([suscripcion]))
    prismaMock.venue.findUnique.mockResolvedValue({ stripeCustomerId: 'cus_1' } as never)
    prismaMock.venueFeature.findMany.mockResolvedValue([] as never)
    prismaMock.billingObligationConflict.findMany.mockResolvedValue([] as never)
    prismaMock.feature.findMany.mockResolvedValue([{ code: 'PLAN_PRO', stripeProductId: 'prod_pro' }] as never)
  })

  it('Básico v2 pagado con las funciones de Gratis cuenta como PLAN en las obligaciones: un Checkout clásico encima → 409', async () => {
    prismaMock.hybridPurchase.findMany.mockResolvedValue([
      {
        id: 'purchase',
        stripeSubscriptionId: 'sub_h',
        stripeCustomerId: 'cus_1',
        operations: [],
        contracts: [
          {
            stripeItemId: 'si_h',
            pendingEffectiveAt: null,
            createdAt: new Date('2027-01-01T00:00:00Z'),
            publication: { stripePriceId: 'price_h', stripeRenewalPriceId: null },
            // Sin una sola función de más que Gratis: como PAQUETE sería invisible para «a lo sumo un plan».
            featureCodes: [],
            planTier: null,
            planId: 'BASICO_2',
          },
        ],
      },
    ] as never)
    const { vivas } = await inventarioDeObligaciones('cven1', { repartos: REPARTOS_V1 })
    expect(vivas).toEqual([{ subscriptionId: 'sub_h', proyecciones: [{ tipo: 'PLAN', tier: null, planId: 'BASICO_2', featureCodes: [] }] }])
    // El Checkout clásico de Pro encima: la regla común lo niega con el 409 de «ya tiene un plan».
    expect(evaluarCompatibilidad(vivas, { tipo: 'PLAN', tier: 'PRO' }, elPlanConcede)).toEqual({
      ok: false,
      codigo: 'PLAN_YA_CONTRATADO',
      suscripciones: ['sub_h'],
    })
  })

  it('un contrato v2 PRO no recibe las funciones del reparto vigente de PRO', () => {
    const createdAt = new Date('2027-01-01T00:00:00Z')
    // Con o sin el tier para las apps viejas: lo que da es lo que se congeló al comprarlo.
    expect(loQueDaElContrato({ planTier: 'PRO', planId: 'PRO', featureCodes: ['CFDI'], createdAt }, REPARTOS_V1)).toEqual(['CFDI'])
    expect(loQueDaElContrato({ planTier: null, planId: 'PRO', featureCodes: ['CFDI'], createdAt }, REPARTOS_V1)).toEqual(['CFDI'])
    // REGRESIÓN: un contrato clásico de Pro (sin planId) sigue sumando lo que su plan le da por la regla 6, igual que antes.
    const clasico = loQueDaElContrato({ planTier: 'PRO', planId: null, featureCodes: ['CFDI'], createdAt }, REPARTOS_V1)
    expect(clasico).toEqual(
      [
        ...new Set(['CFDI', ...codigosDelPlan({ legacy: [], campana: ['PRO'], pagadas: [{ tier: 'PRO', entrada: 1 }] }, REPARTOS_V1)]),
      ].sort(),
    )
    expect(clasico.length).toBeGreaterThan(1)
    // Y sin el campo (los lectores de siempre), igual que antes.
    expect(loQueDaElContrato({ planTier: 'PRO', featureCodes: ['CFDI'], createdAt }, REPARTOS_V1)).toEqual(clasico)
  })
})

describe('H4 · ¿puede comprar OTRO plan hoy, y qué suscripción reemplazaría?', () => {
  const contrato = prismaMock.hybridContract.findFirst as jest.Mock
  const estado = (manda: object, obligacion: object | null = null) =>
    ({ manda, obligacion }) as Parameters<typeof suscripcionQueReemplaza>[1]
  /** Cancelada en Stripe, ya observada: no hay qué reemplazar, y sus días pagados se respetan (409 PLAN_PAGADO_VIGENTE). */
  const SIN_CANCELADAS = { operations: { none: { step: 'CANCEL_AT_CUT', status: 'OBSERVED' } } }
  beforeEach(() => {
    mockListos = true
    contrato.mockReset().mockResolvedValue({ stripeSubscriptionId: 'sub_h' })
    prismaMock.contratoLocal.findMany.mockReset().mockResolvedValue([] as never)
    prismaMock.venue.findUnique.mockResolvedValue({ timezone: 'America/Mexico_City' } as never)
    mockPagados.mockReset().mockResolvedValue([])
  })

  it('la que manda; si no, la de su obligación; si no, la de su último contrato pagado y abierto', async () => {
    expect(await suscripcionQueReemplaza('venue', estado({ fuente: 'HIBRIDO', contratoId: 'hc_1' }))).toBe('sub_h')
    expect(contrato.mock.calls[0][0].where).toEqual({ id: 'hc_1', venueId: 'venue', purchase: SIN_CANCELADAS })
    const suya = { tipo: 'SUSCRIPCION', stripeSubscriptionId: 'sub_o' }
    expect(await suscripcionQueReemplaza('venue', estado({ fuente: 'LOCAL', contratoId: 'cl_1' }, suya))).toBe('sub_o')
    expect(contrato).toHaveBeenCalledTimes(1)
    expect(await suscripcionQueReemplaza('venue', estado({ fuente: 'NINGUNO', contratoId: null }))).toBe('sub_h')
    expect(contrato.mock.calls[1][0].where).toMatchObject({
      venueId: 'venue',
      planId: { not: null },
      endedAt: null,
      purchase: SIN_CANCELADAS,
    })
    contrato.mockResolvedValue(null)
    expect(await suscripcionQueReemplaza('venue', estado({ fuente: 'NINGUNO', contratoId: null }))).toBeNull()
  })

  it('lo contesta la regla que rechaza la compra; un error que no es su rechazo sube', async () => {
    mockPagados.mockResolvedValue([{ planId: 'BASICO_2', stripeSubscriptionId: 'sub_h', hasta: new Date('2027-01-30T18:00:00.000Z') }])
    expect(await puedeComprarOtroPlan('venue', ahora, 'sub_h')).toBe(true)
    expect(await puedeComprarOtroPlan('venue', ahora, null)).toBe(false)
    mockPagados.mockRejectedValue(new Error('la base no contesta'))
    await expect(puedeComprarOtroPlan('venue', ahora, null)).rejects.toThrow('la base no contesta')
  })
})

describe('E2 · exigirQueSeCobreHoy (R31, R34): ¿esta compra con tarjeta se cobra hoy?', () => {
  const locales = (filas: Array<{ tipo: string; planId: string }>) => prismaMock.contratoLocal.findMany.mockResolvedValue(filas as never)
  beforeEach(() => {
    mockListos = true
    prismaMock.contratoLocal.findMany.mockReset().mockResolvedValue([] as never)
    mockPagados.mockReset().mockResolvedValue([])
  })

  it('cobertura vigente (prueba, prepago o cortesía) del MISMO plan → 409 GUARDA_LA_TARJETA', async () => {
    for (const tipo of ['PRUEBA', 'PREPAGO', 'CORTESIA']) {
      locales([{ tipo, planId: 'PRO' }])
      await expect(exigirQueSeCobreHoy(prismaMock, 'venue', 'PRO', ahora)).rejects.toMatchObject({
        statusCode: 409,
        code: 'GUARDA_LA_TARJETA',
      })
    }
    // Se pregunta por lo vivo del negocio (también lo que empieza después), acotado.
    expect(prismaMock.contratoLocal.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: { venueId: 'venue', endedAt: null, endsAt: { gt: ahora }, tipo: { in: ['PRUEBA', 'PREPAGO', 'CORTESIA'] } },
        take: expect.any(Number),
      }),
    )
  })

  it('un prepago vigente de OTRO plan → 409 PREPAGO_VIGENTE (el cambio va por «Ya te pagué», §3.3)', async () => {
    locales([{ tipo: 'PREPAGO', planId: 'BASICO_2' }])
    await expect(exigirQueSeCobreHoy(prismaMock, 'venue', 'PRO', ahora)).rejects.toMatchObject({
      statusCode: 409,
      code: 'PREPAGO_VIGENTE',
    })
  })

  it('la prueba o la cortesía de otro plan no frenan: el plan nuevo se cobra hoy', async () => {
    locales([
      { tipo: 'PRUEBA', planId: 'BASICO_2' },
      { tipo: 'CORTESIA', planId: 'PREMIUM' },
    ])
    await expect(exigirQueSeCobreHoy(prismaMock, 'venue', 'PRO', ahora)).resolves.toBeUndefined()
    locales([])
    await expect(exigirQueSeCobreHoy(prismaMock, 'venue', 'PRO', ahora)).resolves.toBeUndefined()
  })

  // Ola r6, seguimiento (punto 2), y ola r7 (A y C): un periodo pagado con tarjeta que la compra no reemplaza, leído del estado común.
  describe('periodo pagado que esta compra no reemplaza', () => {
    const hasta = new Date('2027-01-30T18:00:00.000Z')
    const pagado = (planId: string) => mockPagados.mockResolvedValue([{ planId, stripeSubscriptionId: 'sub_h', hasta }])
    beforeEach(() => {
      mockPagados.mockReset().mockResolvedValue([])
      prismaMock.venue.findUnique.mockResolvedValue({ timezone: 'America/Mexico_City' } as never)
    })

    it('OTRO plan → 409 PLAN_PAGADO_VIGENTE antes de cobrar: no se cobran dos veces los días pagados', async () => {
      pagado('BASICO_2')
      await expect(exigirQueSeCobreHoy(prismaMock, 'venue', 'PRO', ahora)).rejects.toMatchObject({
        statusCode: 409,
        code: 'PLAN_PAGADO_VIGENTE',
        message: 'Tu plan pagado sigue hasta el 30-ene; podrás cambiarlo desde esa fecha',
      })
      // Ola r7 (A y C): de los periodos válidos del estado común (con la tx de quien llama), no de la marca ni de `paidThrough`.
      expect(mockPagados).toHaveBeenLastCalledWith('venue', ahora, prismaMock)
    })

    it('el MISMO plan → 409 GUARDA_LA_TARJETA, como en la r6 (el periodo nuevo empieza cuando termina lo pagado)', async () => {
      pagado('PRO')
      await expect(exigirQueSeCobreHoy(prismaMock, 'venue', 'PRO', ahora)).rejects.toMatchObject({ code: 'GUARDA_LA_TARJETA' })
    })

    it('ola r7 (A): la suscripción que la compra reemplaza no protege nada; se cambia con crédito (R31)', async () => {
      pagado('BASICO_2')
      await expect(exigirQueSeCobreHoy(prismaMock, 'venue', 'PRO', ahora, ['sub_h'])).resolves.toBeUndefined()
      pagado('PRO')
      await expect(exigirQueSeCobreHoy(prismaMock, 'venue', 'PRO', ahora, ['sub_h'])).resolves.toBeUndefined()
      // Otra que no reemplaza, sí.
      await expect(exigirQueSeCobreHoy(prismaMock, 'venue', 'PRO', ahora, ['sub_otra'])).rejects.toMatchObject({
        code: 'GUARDA_LA_TARJETA',
      })
    })

    it('sin ese periodo, otro plan se cobra hoy (R31)', async () => {
      await expect(exigirQueSeCobreHoy(prismaMock, 'venue', 'PRO', ahora)).resolves.toBeUndefined()
    })
  })

  it('con el interruptor apagado no lee nada (la compra de un plan v2 ya la niega la venta)', async () => {
    mockListos = false
    locales([{ tipo: 'PREPAGO', planId: 'PRO' }])
    await expect(exigirQueSeCobreHoy(prismaMock, 'venue', 'PRO', ahora)).resolves.toBeUndefined()
    expect(prismaMock.contratoLocal.findMany).not.toHaveBeenCalled()
    expect(mockPagados).not.toHaveBeenCalled()
  })
})
