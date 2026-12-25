import { prismaMock } from '../../../__helpers__/setup'
import * as stripeService from '@/services/stripe.service'
import { BadRequestError } from '@/errors/AppError'
import { getPlanState, cancelPlan, reactivatePlan, planesLibresPrendidos } from '@/services/dashboard/planState.service'
import { logAction } from '@/services/dashboard/activity-log.service'
import logger from '@/config/logger'
import { definicionDePrueba, definicionV2DePrueba, punteroA } from '@tests/__helpers__/planOfferFixtures'
import { conElPlanDeLaV2 } from '@/services/billing/planOfferV2'
import { renderPlan } from '@/services/support/data/planText'
import type { DataScope } from '@/services/support/data/catalog'

jest.mock('@/services/stripe.service')
const mockStripe = stripeService as jest.Mocked<typeof stripeService>
// E9: el contrato nuevo que manda, la CLABE, los avisos de pago, «Sube a…» y si la suscripción v2 sigue viva se simulan. Sin la marca
// `conContratosNuevos` (todas las pruebas de antes) ninguno se llama.
const mockNuevos = jest.fn()
const mockVence = jest.fn()
/** Ola E r4: lo que autorizó pagar, sobre la lectura de `loQueVence` (su cálculo real se prueba en `planQueManda.test.ts`). */
const mockObligacion = jest.fn()
jest.mock('@/services/planesLibres/planQueManda', () => ({
  ...jest.requireActual('@/services/planesLibres/planQueManda'),
  contratosNuevosQueMandan: (...a: unknown[]) => mockNuevos(...a),
  loQueVence: (...a: unknown[]) => mockVence(...a),
  estadoDelPlan: async (...a: unknown[]) => {
    const v = await mockVence(...a)
    return { ...v, obligacion: (await mockObligacion(v)) ?? null }
  },
}))
const mockClabe = jest.fn()
const mockIntentos = jest.fn()
jest.mock('@/services/planesLibres/pagoManual/intentos.service', () => ({
  ...jest.requireActual('@/services/planesLibres/pagoManual/intentos.service'),
  cuentaParaTransferir: () => mockClabe(),
  misIntentos: (...a: unknown[]) => mockIntentos(...a),
}))
// Planes libres B (founder, 20-dic, «b»): la transferencia sólo existe con el registro de depósitos estrenado.
let mockEstrenado: { estrenadoEn: Date } | null = { estrenadoEn: new Date('2026-12-01T00:00:00Z') }
jest.mock('@/services/depositos/depositos.service', () => ({
  ...jest.requireActual('@/services/depositos/depositos.service'),
  registroEstrenado: async () => mockEstrenado,
}))
const mockSube = jest.fn()
jest.mock('@/services/planesLibres/toques.service', () => ({
  ...jest.requireActual('@/services/planesLibres/toques.service'),
  sugerenciaDeSubida: (...a: unknown[]) => mockSube(...a),
}))
// E9 fix round 1 (Important #3): los botones de «Tu plan» sólo con el interruptor prendido; apagado, «Tu plan» es el de hoy.
let mockListos = true
jest.mock('@/services/billing/planesLibresListos', () => ({
  ...jest.requireActual('@/services/billing/planesLibresListos'),
  get PLANES_LIBRES_LISTOS() {
    return mockListos
  },
}))
const mockViva = jest.fn()
/** H4: qué suscripción reemplazaría la compra de otro plan, y si su regla la deja pasar (de verdad, en la matriz del estado común). */
const mockReemplaza = jest.fn()
const mockPuede = jest.fn()
jest.mock('@/services/planesLibres/compraDePlan.service', () => ({
  ...jest.requireActual('@/services/planesLibres/compraDePlan.service'),
  sigueViva: (...a: unknown[]) => mockViva(...a),
  suscripcionQueReemplaza: (...a: unknown[]) => mockReemplaza(...a),
  puedeComprarOtroPlan: (...a: unknown[]) => mockPuede(...a),
}))

const DAY_MS = 86400000
const future = new Date(Date.now() + 30 * DAY_MS)
/** Created 60 days ago → past the 30-day retention tenure threshold (eligible). */
const tenuredCreatedAt = new Date(Date.now() - 60 * DAY_MS)
/** Created 5 days ago → inside the first billing cycle (NOT eligible for the discount). */
const freshCreatedAt = new Date(Date.now() - 5 * DAY_MS)

/** Build a retrievePlanSubscription summary with eligible defaults (tenured, no discount). */
function subSummary(overrides: Record<string, unknown> = {}) {
  return {
    status: 'active',
    cancelAtPeriodEnd: false,
    currentPeriodEnd: future,
    createdAt: tenuredCreatedAt,
    hasActiveDiscount: false,
    // Añadido por OTRA sesión al tipo de producción en `fe1b1499` (la pausa de cobranza) sin actualizar este ayudante:
    // el commit dejó `develop` sin typechequear (8 errores TS2345). Aquí sólo se hace compilar — sin cambiar comportamiento,
    // porque `null` es lo que ya asumía cada aserción de esta suite.
    pausedUntil: null as Date | null,
    interval: 'month' as const,
    grossAmountCents: 115884,
    // D5: el cupón vigente que lee retrievePlanSubscription; sin cupón, null (lo que ya asumía cada aserción).
    descuento: null as import('@/services/billing/descuentoDelPlan').DescuentoDelPlan | null,
    // Planes editables (B2, Task 7): una suscripción de hoy no es una prueba sin tarjeta (lo que ya asumía cada aserción).
    sinTarjeta: false,
    trialEnd: null as Date | null,
    noHabraCobro: false,
    ...overrides,
  }
}

function planProFeature(overrides: Record<string, unknown> = {}) {
  return {
    id: 'vf_1',
    venueId: 'venue_1',
    active: true,
    endDate: null,
    suspendedAt: null,
    gracePeriodEndsAt: null,
    monthlyPrice: { toNumber: () => 999 }, // Prisma.Decimal-like
    stripeSubscriptionId: 'sub_123',
    feature: { code: 'PLAN_PRO', name: 'Plan Avoqado Pro' },
    ...overrides,
  }
}

function planContract(overrides: Record<string, unknown> = {}) {
  return {
    id: 'hc_1',
    venueId: 'venue_1',
    planTier: 'PRO',
    stripeSubscriptionId: 'sub_h1',
    revision: 3,
    paidThrough: future,
    cancelAt: null,
    endedAt: null,
    publication: {
      definition: {
        schemaVersion: 1,
        kind: 'PLAN',
        planTier: 'PRO',
        terms: {
          currency: 'MXN',
          interval: 'MONTHLY',
          price: 1158.84,
          taxIncluded: true,
          promotionCycles: 3,
          renewal: { kind: 'SAME_PRICE' },
        },
      },
    },
    purchase: { lastIssue: null },
    ...overrides,
  }
}

describe('planState.service', () => {
  beforeEach(() => {
    prismaMock.venue.findUnique.mockResolvedValue({ id: 'venue_1', stripeCustomerId: 'cus_1', stripePaymentMethodId: null })
  })

  // 1. getPlanState
  describe('getPlanState', () => {
    it('returns state "none" with hasPlan=false when there is no PLAN_PRO VenueFeature', async () => {
      prismaMock.venueFeature.findMany.mockResolvedValue([])
      const result = await getPlanState('venue_1')
      expect(result.hasPlan).toBe(false)
      expect(result.state).toBe('none')
      expect(result.stripeSubscriptionId).toBeNull()
    })

    it('🔴 (hz:627e2d60:D8) dice que la sucursal está suspendida, con fila de plan o sin ella; si opera, el campo no viene', async () => {
      const conEstado = (status: string) =>
        prismaMock.venue.findUnique.mockResolvedValue({ id: 'venue_1', stripeCustomerId: 'cus_1', status })
      mockStripe.retrievePlanSubscription.mockResolvedValue(subSummary())
      for (const fila of [[], [planProFeature()]]) {
        prismaMock.venueFeature.findMany.mockResolvedValue(fila)
        for (const status of ['SUSPENDED', 'ADMIN_SUSPENDED', 'CLOSED']) {
          conEstado(status)
          expect((await getPlanState('venue_1')).sucursalSuspendida).toBe(true)
        }
        for (const status of ['ACTIVE', 'TRIAL', 'PENDING_ACTIVATION']) {
          conEstado(status)
          expect(await getPlanState('venue_1')).not.toHaveProperty('sucursalSuspendida')
        }
      }
    })

    it('returns "active" with real currentPeriodEnd + IVA gross/base price from Stripe', async () => {
      prismaMock.venueFeature.findMany.mockResolvedValue([planProFeature()])
      mockStripe.retrievePlanSubscription.mockResolvedValue(subSummary())
      const result = await getPlanState('venue_1')
      expect(result.state).toBe('active')
      expect(result.planTier).toBe('PRO')
      expect(result.planName).toBe('Plan Avoqado Pro')
      expect(result.interval).toBe('month')
      expect(result.currentPeriodEnd).toBe(future.toISOString())
      expect(result.price).toEqual({ base: 999, gross: 1158.84, currency: 'MXN' })
      expect(result.stripeSubscriptionId).toBe('sub_123')
      // Tenured (60d) + no discount → eligible for the retention discount offer.
      expect(result.retentionOfferEligible).toBe(true)
    })

    it.each([
      ['trialing + cancel_at_period_end → ENDS_FREE', { status: 'trialing', cancelAtPeriodEnd: true }, 'ENDS_FREE'],
      ['trialing sin cancelar → RENEWS_AS_PRO', { status: 'trialing', cancelAtPeriodEnd: false }, 'RENEWS_AS_PRO'],
      ['active → null (no es prueba)', { status: 'active', cancelAtPeriodEnd: true }, null],
    ])('Plan Básico: trialModality %s', async (_caso, sub, esperado) => {
      prismaMock.venueFeature.findMany.mockResolvedValue([planProFeature()])
      mockStripe.retrievePlanSubscription.mockResolvedValue(subSummary(sub))
      expect((await getPlanState('venue_1')).trialModality).toBe(esperado)
    })

    it('Plan Básico: si Stripe no contesta, trialModality null (nunca se inventa)', async () => {
      prismaMock.venueFeature.findMany.mockResolvedValue([planProFeature()])
      mockStripe.retrievePlanSubscription.mockRejectedValue(new Error('Stripe caído'))
      expect((await getPlanState('venue_1')).trialModality).toBeNull()
    })

    it('🔴 Codex C8: con DOS filas de plan (la vieja retirada primero) administra la VIGENTE', async () => {
      prismaMock.venueFeature.findMany.mockResolvedValue([
        planProFeature({ id: 'vf_viejo', active: false, stripeSubscriptionId: null }),
        planProFeature({
          id: 'vf_premium',
          stripeSubscriptionId: 'sub_premium',
          feature: { code: 'PLAN_PREMIUM', name: 'Plan Avoqado Premium' },
        }),
      ])
      mockStripe.retrievePlanSubscription.mockResolvedValue(subSummary())

      const result = await getPlanState('venue_1')

      expect(result.state).toBe('active')
      expect(result.planTier).toBe('PREMIUM')
      expect(result.stripeSubscriptionId).toBe('sub_premium')
    })

    it('returns "canceling" when Stripe sub has cancelAtPeriodEnd=true', async () => {
      prismaMock.venueFeature.findMany.mockResolvedValue([planProFeature()])
      mockStripe.retrievePlanSubscription.mockResolvedValue(subSummary({ cancelAtPeriodEnd: true }))
      const result = await getPlanState('venue_1')
      expect(result.state).toBe('canceling')
      expect(result.cancelAtPeriodEnd).toBe(true)
    })

    it('hz:126035cb:D17: a quien paga por año no se le ofrece «30 % por 3 meses»', async () => {
      prismaMock.venueFeature.findMany.mockResolvedValue([planProFeature()])
      mockStripe.retrievePlanSubscription.mockResolvedValue(subSummary({ interval: 'year' }))
      expect(await getPlanState('venue_1')).toMatchObject({ interval: 'year', retentionOfferEligible: false })
    })

    it('retentionOfferEligible reflects tenure and active-discount state', async () => {
      // Eligible baseline (tenured, no discount).
      prismaMock.venueFeature.findMany.mockResolvedValue([planProFeature()])
      mockStripe.retrievePlanSubscription.mockResolvedValue(subSummary())
      expect((await getPlanState('venue_1')).retentionOfferEligible).toBe(true)

      // Tenure < 30 days → NOT eligible (anti-farm).
      prismaMock.venueFeature.findMany.mockResolvedValue([planProFeature()])
      mockStripe.retrievePlanSubscription.mockResolvedValue(subSummary({ createdAt: freshCreatedAt }))
      expect((await getPlanState('venue_1')).retentionOfferEligible).toBe(false)

      // Discount already active → NOT eligible (non-stackable).
      prismaMock.venueFeature.findMany.mockResolvedValue([planProFeature()])
      mockStripe.retrievePlanSubscription.mockResolvedValue(subSummary({ hasActiveDiscount: true }))
      expect((await getPlanState('venue_1')).retentionOfferEligible).toBe(false)

      // DB-only plan (no Stripe sub) → NOT eligible (nothing to discount).
      prismaMock.venueFeature.findMany.mockResolvedValue([planProFeature({ stripeSubscriptionId: null })])
      expect((await getPlanState('venue_1')).retentionOfferEligible).toBe(false)
    })

    it('returns "trial" with trialEndsAt and no Stripe call failing the response (DB-only trial)', async () => {
      prismaMock.venueFeature.findMany.mockResolvedValue([planProFeature({ endDate: future, stripeSubscriptionId: null })])
      const result = await getPlanState('venue_1')
      expect(result.state).toBe('trial')
      expect(result.trialEndsAt).toBe(future.toISOString())
      expect(result.currentPeriodEnd).toBeNull()
      expect(mockStripe.retrievePlanSubscription).not.toHaveBeenCalled()
      // No Stripe sub → never eligible for the retention discount offer.
      expect(result.retentionOfferEligible).toBe(false)
    })

    it('returns "suspended" and tolerates a Stripe retrieve error (nulls, never throws)', async () => {
      // monthlyPrice nulled so the only price source would be Stripe; with Stripe down → price null.
      prismaMock.venueFeature.findMany.mockResolvedValue([
        // Suspender apaga la fila (`active: false`, stripe.service.ts): con `active: true` se probaba un estado que no existe.
        planProFeature({ active: false, suspendedAt: new Date(Date.now() - 86400000), monthlyPrice: null }),
      ])
      mockStripe.retrievePlanSubscription.mockRejectedValue(new Error('stripe down'))
      const result = await getPlanState('venue_1')
      expect(result.state).toBe('suspended')
      expect(result.currentPeriodEnd).toBeNull()
      expect(result.price).toBeNull()
      expect(result.origin?.kind).toBe('CLASSIC')
    })

    // hz:nube0000:nafc2676: «Tu plan» enseñaba «Gratis», sin el aviso de pago ni «Actualizar método de pago», justo a quien los correos
    // de cobranza mandan ahí a poner su tarjeta.
    describe('origen de un plan suspendido por falta de pago', () => {
      beforeEach(() => prismaMock.hybridContract.findFirst.mockResolvedValue(null))
      const suspendido = (extra: Record<string, unknown> = {}) =>
        planProFeature({ active: false, suspendedAt: new Date(Date.now() - 3 * 86400000), ...extra })

      it.each(['past_due', 'unpaid'])('🔴 debe y todavía puede pagar (Stripe %s) → CLASSIC, con su suscripción', async status => {
        prismaMock.venueFeature.findMany.mockResolvedValue([suspendido()])
        mockStripe.retrievePlanSubscription.mockResolvedValue(subSummary({ status }))
        const result = await getPlanState('venue_1')
        expect(result.state).toBe('suspended')
        expect(result.origin).toMatchObject({ kind: 'CLASSIC', tier: 'PRO', subscriptionId: 'sub_123' })
        // Las ofertas para quedarse piden un plan que dé acceso: a él se las rechazarían.
        expect(result).toMatchObject({ retentionOfferEligible: false, pauseOfferEligible: false })
      })

      it.each(['canceled', 'incomplete_expired'])('Stripe ya la terminó (%s) → NONE: se contrata de nuevo', async status => {
        prismaMock.venueFeature.findMany.mockResolvedValue([suspendido()])
        mockStripe.retrievePlanSubscription.mockResolvedValue(subSummary({ status }))
        expect((await getPlanState('venue_1')).origin?.kind).toBe('NONE')
      })

      it('Stripe afirma que esa suscripción no existe → NONE: puede volver a contratar', async () => {
        prismaMock.venueFeature.findMany.mockResolvedValue([suspendido()])
        mockStripe.retrievePlanSubscription.mockRejectedValue(
          Object.assign(new Error('No such subscription'), { code: 'resource_missing' }),
        )
        expect((await getPlanState('venue_1')).origin?.kind).toBe('NONE')
      })

      it('🔴 vencida la gracia de su prueba (sin `suspendedAt` todavía) → sin ofertas para quedarse', async () => {
        const ayer = new Date(Date.now() - 86400000)
        prismaMock.venueFeature.findMany.mockResolvedValue([planProFeature({ endDate: ayer, gracePeriodEndsAt: ayer })])
        mockStripe.retrievePlanSubscription.mockResolvedValue(subSummary({ status: 'past_due' }))
        expect((await getPlanState('venue_1')).retentionOfferEligible).toBe(false)
      })

      it('sin suscripción en la fila (la canceló la tarea de los 14 días) → NONE', async () => {
        prismaMock.venueFeature.findMany.mockResolvedValue([suspendido({ stripeSubscriptionId: null })])
        expect((await getPlanState('venue_1')).origin?.kind).toBe('NONE')
      })

      it('con un contrato vigente gana el contrato', async () => {
        prismaMock.venueFeature.findMany.mockResolvedValue([suspendido()])
        prismaMock.hybridContract.findFirst.mockResolvedValue(planContract())
        mockStripe.retrievePlanSubscription.mockResolvedValue(subSummary({ status: 'past_due' }))
        expect((await getPlanState('venue_1')).origin?.kind).toBe('CONTRACT')
      })

      it('apagada SIN suspender (retirada) sigue sin contar', async () => {
        prismaMock.venueFeature.findMany.mockResolvedValue([planProFeature({ active: false })])
        mockStripe.retrievePlanSubscription.mockResolvedValue(subSummary({ status: 'past_due' }))
        expect((await getPlanState('venue_1')).origin?.kind).toBe('NONE')
      })
    })
  })

  // 2. cancelPlan / reactivatePlan
  describe('cancelPlan / reactivatePlan', () => {
    it('cancelPlan flips cancel_at_period_end=true (NOT immediate cancel) and returns updated state', async () => {
      prismaMock.venueFeature.findMany
        .mockResolvedValueOnce([planProFeature()]) // initial fetch for the sub id
        .mockResolvedValueOnce([planProFeature()]) // re-fetch inside getPlanState
      mockStripe.setSubscriptionCancelAtPeriodEnd.mockResolvedValue({} as any)
      // Antes del flip todavía renueva (si ya terminaba, cancelar es un no-op: planState.cancelIdempotente.test.ts).
      mockStripe.retrievePlanSubscription.mockResolvedValueOnce(subSummary()).mockResolvedValue(subSummary({ cancelAtPeriodEnd: true }))
      const result = await cancelPlan('venue_1')
      expect(mockStripe.setSubscriptionCancelAtPeriodEnd).toHaveBeenCalledWith('sub_123', true)
      expect(mockStripe.cancelSubscription).not.toHaveBeenCalled()
      expect(result.state).toBe('canceling')
    })

    it('reactivatePlan flips cancel_at_period_end=false', async () => {
      prismaMock.venueFeature.findMany.mockResolvedValueOnce([planProFeature()]).mockResolvedValueOnce([planProFeature()])
      mockStripe.setSubscriptionCancelAtPeriodEnd.mockResolvedValue({} as any)
      mockStripe.retrievePlanSubscription.mockResolvedValue(subSummary())
      const result = await reactivatePlan('venue_1')
      expect(mockStripe.setSubscriptionCancelAtPeriodEnd).toHaveBeenCalledWith('sub_123', false)
      expect(result.state).toBe('active')
    })

    // Plan Básico (17-nov): «Quedarme en Pro» es este «Reactivar plan» sobre una prueba que termina sin cobrar.
    it('🔴 «Quedarme en Pro»: reactivar una prueba ENDS_FREE quita cancel_at_period_end y queda RENEWS_AS_PRO', async () => {
      prismaMock.venueFeature.findMany.mockResolvedValueOnce([planProFeature()]).mockResolvedValueOnce([planProFeature()])
      mockStripe.setSubscriptionCancelAtPeriodEnd.mockResolvedValue({} as any)
      mockStripe.retrievePlanSubscription
        .mockResolvedValueOnce(subSummary({ status: 'trialing', cancelAtPeriodEnd: true })) // antes: termina sin cobrar
        .mockResolvedValueOnce(subSummary({ status: 'trialing', cancelAtPeriodEnd: false })) // después del flip
      const result = await reactivatePlan('venue_1')
      expect(mockStripe.setSubscriptionCancelAtPeriodEnd).toHaveBeenCalledWith('sub_123', false)
      expect(result.trialModality).toBe('RENEWS_AS_PRO')
    })

    it('cancelPlan throws BadRequestError when there is no Stripe subscription', async () => {
      prismaMock.venueFeature.findMany.mockResolvedValue([planProFeature({ stripeSubscriptionId: null })])
      await expect(cancelPlan('venue_1')).rejects.toThrow(BadRequestError)
      await expect(cancelPlan('venue_1')).rejects.toThrow('suscripción de Stripe que cancelar')
    })

    it('cancelPlan throws BadRequestError when there is no PLAN_PRO plan at all', async () => {
      prismaMock.venueFeature.findMany.mockResolvedValue([])
      await expect(cancelPlan('venue_1')).rejects.toThrow(BadRequestError)
    })
  })

  describe('cancelPlan with the owner reason', () => {
    beforeEach(() => {
      prismaMock.venueFeature.findMany.mockResolvedValue([planProFeature()])
      mockStripe.retrievePlanSubscription.mockResolvedValue(subSummary())
      mockStripe.setSubscriptionCancelAtPeriodEnd.mockResolvedValue({} as any)
    })

    it('sends Stripe the mapped reason and audits ours, with the actor', async () => {
      await cancelPlan('venue_1', { reason: 'TEMPORARY', comment: 'Cerramos en agosto', staffId: 'staff_1' })
      expect(mockStripe.setSubscriptionCancelAtPeriodEnd).toHaveBeenCalledWith('sub_123', true, {
        feedback: 'unused',
        comment: '[temporal] Cerramos en agosto',
      })
      expect(logAction).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'PLAN_CANCEL_SCHEDULED',
          staffId: 'staff_1',
          data: expect.objectContaining({ reason: 'TEMPORARY', comment: 'Cerramos en agosto' }),
        }),
      )
    })

    it('without a reason behaves as before: two arguments to Stripe and no reason in the audit', async () => {
      await cancelPlan('venue_1')
      expect(mockStripe.setSubscriptionCancelAtPeriodEnd).toHaveBeenCalledWith('sub_123', true)
      const data = (logAction as jest.Mock).mock.calls.at(-1)[0].data
      expect(data).not.toHaveProperty('reason')
      expect(data).not.toHaveProperty('comment')
    })
  })

  describe('origin: the one obligation behind "Tu plan"', () => {
    it('CLASSIC: the live classic row, with its Stripe price and period', async () => {
      prismaMock.venueFeature.findMany.mockResolvedValue([planProFeature()])
      mockStripe.retrievePlanSubscription.mockResolvedValue(subSummary())
      const { origin } = await getPlanState('venue_1')
      expect(origin).toEqual({
        kind: 'CLASSIC',
        tier: 'PRO',
        price: { base: 999, gross: 1158.84, currency: 'MXN' },
        interval: 'month',
        currentPeriodEnd: future.toISOString(),
        cancelAt: null,
        contractId: null,
        contractRevision: null,
        subscriptionId: 'sub_123',
        paymentIssue: null,
        // D5: sin cupón → sin descuento.
        discount: null,
      })
    })

    it('CLASSIC scheduled to end: cancelAt is the period end', async () => {
      prismaMock.venueFeature.findMany.mockResolvedValue([planProFeature()])
      mockStripe.retrievePlanSubscription.mockResolvedValue(subSummary({ cancelAtPeriodEnd: true }))
      expect((await getPlanState('venue_1')).origin?.cancelAt).toBe(future.toISOString())
    })

    it('COMP: a plan row without Stripe says until when, with no price', async () => {
      const until = new Date(Date.now() + 10 * DAY_MS)
      prismaMock.venueFeature.findMany.mockResolvedValue([planProFeature({ stripeSubscriptionId: null, endDate: until })])
      prismaMock.hybridContract.findFirst.mockResolvedValue(null)
      const { origin } = await getPlanState('venue_1')
      expect(origin).toMatchObject({ kind: 'COMP', tier: 'PRO', price: null, currentPeriodEnd: until.toISOString() })
    })

    it('R4b: a paid plan contract wins over a courtesy/trial row inside its dates', async () => {
      const until = new Date(Date.now() + 10 * DAY_MS)
      prismaMock.venueFeature.findMany.mockResolvedValue([planProFeature({ stripeSubscriptionId: null, endDate: until })])
      prismaMock.hybridContract.findFirst.mockResolvedValue(planContract())
      prismaMock.hybridPaymentPeriod.findFirst.mockResolvedValue(null)
      expect((await getPlanState('venue_1')).origin).toMatchObject({ kind: 'CONTRACT', tier: 'PRO', contractId: 'hc_1' })
    })

    it('R4a: a contract whose stored offer is invalid degrades to no price, never throws', async () => {
      prismaMock.venueFeature.findMany.mockResolvedValue([])
      prismaMock.hybridContract.findFirst.mockResolvedValue(planContract({ publication: { definition: { kind: 'PLAN', garbage: true } } }))
      prismaMock.hybridPaymentPeriod.findFirst.mockResolvedValue(null)
      const { origin } = await getPlanState('venue_1')
      expect(origin).toMatchObject({ kind: 'CONTRACT', tier: 'PRO', price: null, contractId: 'hc_1' })
      expect(logger.warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ venueId: 'venue_1', contractId: 'hc_1' }))
    })

    it('CONTRACT: the live plan contract, with what its last paid period charged', async () => {
      prismaMock.venueFeature.findMany.mockResolvedValue([])
      prismaMock.hybridContract.findFirst.mockResolvedValue(planContract())
      prismaMock.hybridPaymentPeriod.findFirst.mockResolvedValue({ composition: [{ contractId: 'hc_1', amount: '22.00' }] })
      expect((await getPlanState('venue_1')).origin).toEqual({
        kind: 'CONTRACT',
        tier: 'PRO',
        price: { base: 18.97, gross: 22, currency: 'MXN' },
        interval: 'month',
        currentPeriodEnd: future.toISOString(),
        cancelAt: null,
        contractId: 'hc_1',
        contractRevision: 3,
        subscriptionId: 'sub_h1',
        paymentIssue: null,
      })
    })

    it('CONTRACT before any paid period uses the offer price', async () => {
      prismaMock.venueFeature.findMany.mockResolvedValue([])
      prismaMock.hybridContract.findFirst.mockResolvedValue(planContract())
      prismaMock.hybridPaymentPeriod.findFirst.mockResolvedValue(null)
      expect((await getPlanState('venue_1')).origin?.price).toEqual({ base: 999, gross: 1158.84, currency: 'MXN' })
    })

    // hz:126035cb:D19: «Tu plan» no puede decir «sigue activo hasta…» de un mes que ya se acabó sin que se cobrara el siguiente.
    it('CONTRACT con la renovación sin cobrar: lo dice, y con cuáles se cancela', async () => {
      const deLaCompra = (id: string, paidThrough: Date) => ({
        ...planContract({ id, paidThrough }),
        planId: null,
        startsAt: new Date(paidThrough.getTime() - 31 * DAY_MS),
        publication: { name: `Nombre de ${id}`, definition: planContract().publication.definition },
      })
      const origen = async (...contracts: ReturnType<typeof deLaCompra>[]) => {
        prismaMock.venueFeature.findMany.mockResolvedValue([])
        prismaMock.hybridPaymentPeriod.findFirst.mockResolvedValue(null)
        prismaMock.hybridContract.findFirst.mockResolvedValue(
          planContract({ paidThrough: contracts[0].paidThrough, purchase: { lastIssue: null, contracts } }),
        )
        return (await getPlanState('venue_1')).origin
      }
      const ayer = new Date(Date.now() - DAY_MS)
      expect((await origen(deLaCompra('hc_1', ayer)))?.unpaidRenewal).toEqual({ cancelsWith: [] })
      expect((await origen(deLaCompra('hc_1', ayer), deLaCompra('hc_2', ayer)))?.unpaidRenewal).toEqual({
        cancelsWith: [{ id: 'hc_2', name: 'Nombre de hc_2' }],
      })
      expect(await origen(deLaCompra('hc_1', future))).not.toHaveProperty('unpaidRenewal')
      // Una oferta guardada que no se puede leer no tumba «Tu plan» (R4a).
      const ilegible = { ...deLaCompra('hc_2', ayer), publication: { name: 'Rara', definition: { garbage: true } } }
      expect((await origen(deLaCompra('hc_1', ayer), ilegible as never))?.unpaidRenewal).toEqual({
        cancelsWith: [{ id: 'hc_2', name: 'Rara' }],
      })
    })

    it('a retired classic row never wins over a live plan contract', async () => {
      prismaMock.venueFeature.findMany.mockResolvedValue([planProFeature({ active: false, endDate: new Date(Date.now() - DAY_MS) })])
      mockStripe.retrievePlanSubscription.mockResolvedValue(subSummary({ status: 'canceled' }))
      prismaMock.hybridContract.findFirst.mockResolvedValue(planContract({ planTier: 'PREMIUM' }))
      prismaMock.hybridPaymentPeriod.findFirst.mockResolvedValue(null)
      expect((await getPlanState('venue_1')).origin).toMatchObject({ kind: 'CONTRACT', tier: 'PREMIUM' })
    })

    it('skips contracts that ended or whose cancellation already took effect, Premium first', async () => {
      prismaMock.venueFeature.findMany.mockResolvedValue([])
      await getPlanState('venue_1')
      expect(prismaMock.hybridContract.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            venueId: 'venue_1',
            endedAt: null,
            planTier: { in: ['PRO', 'PREMIUM'] },
            OR: [{ cancelAt: null }, { cancelAt: { gt: expect.any(Date) } }],
          },
          orderBy: [{ planTier: 'asc' }, { createdAt: 'desc' }, { id: 'desc' }],
        }),
      )
    })

    it('NONE: Gratis', async () => {
      prismaMock.venueFeature.findMany.mockResolvedValue([])
      prismaMock.hybridContract.findFirst.mockResolvedValue(null)
      expect((await getPlanState('venue_1')).origin?.kind).toBe('NONE')
    })
  })

  // Founder, 21-dic: «si no pagan el mes no se puede». El campo se queda, siempre en false, para las pestañas viejas del panel.
  it('🔴 pauseOfferEligible: never offered, not even to a live classic plan, and no pause history is read', async () => {
    prismaMock.venueFeature.findMany.mockResolvedValue([planProFeature()])
    mockStripe.retrievePlanSubscription.mockResolvedValue(subSummary({ createdAt: freshCreatedAt }))
    expect((await getPlanState('venue_1')).pauseOfferEligible).toBe(false)
    expect(prismaMock.activityLog.findFirst).not.toHaveBeenCalled()
  })
})

describe('A7 · PlanState con una v2 vigente (lo pone quien ya leyó la oferta: conElPlanDeLaV2)', () => {
  beforeEach(() => {
    prismaMock.venue.findUnique.mockResolvedValue({ id: 'venue_1', stripeCustomerId: 'cus_1', stripePaymentMethodId: null })
  })
  afterEach(() => (prismaMock.planOfferPointer.findUnique as jest.Mock).mockReset())
  const v2 = () => {
    const d = definicionV2DePrueba()
    d.planes[2].displayName = 'Pro Max'
    return { definition: d }
  }

  it('getPlanState no agrega planId aunque rija una v2 (su lectura del puntero sigue siendo sólo la del Básico, con tope)', async () => {
    ;(prismaMock.planOfferPointer.findUnique as jest.Mock).mockResolvedValue(punteroA('ver_v4', 4, v2().definition))
    prismaMock.venueFeature.findMany.mockResolvedValue([planProFeature()])
    mockStripe.retrievePlanSubscription.mockResolvedValue(subSummary())
    const r = await getPlanState('venue_1')
    expect(r).not.toHaveProperty('planId')
    expect(r.planName).toBe('Plan Avoqado Pro')
  })

  it('con la v1 (o sin vigente) conElPlanDeLaV2 deja el estado igual: sin planId y planName el de hoy', async () => {
    prismaMock.venueFeature.findMany.mockResolvedValue([planProFeature()])
    mockStripe.retrievePlanSubscription.mockResolvedValue(subSummary())
    const r = await getPlanState('venue_1')
    expect(conElPlanDeLaV2(r, { definition: definicionDePrueba() })).toEqual(r)
    expect(conElPlanDeLaV2(r, null)).toEqual(r)
  })

  it('con una v2: planId = su plan y planName = el nombre de la vigente; sin plan de pago, Gratis', async () => {
    prismaMock.venueFeature.findMany.mockResolvedValue([planProFeature()])
    mockStripe.retrievePlanSubscription.mockResolvedValue(subSummary())
    expect(conElPlanDeLaV2(await getPlanState('venue_1'), v2())).toMatchObject({ planTier: 'PRO', planId: 'PRO', planName: 'Pro Max' })

    // Sin fila de plan ni contrato (`origin.kind: 'NONE'`): el negocio está en Gratis (Codex código r3 #3).
    prismaMock.venueFeature.findMany.mockResolvedValue([])
    prismaMock.hybridContract.findFirst.mockResolvedValue(null)
    expect(conElPlanDeLaV2(await getPlanState('venue_1'), v2())).toMatchObject({ planTier: null, planId: 'FREE', planName: 'Gratis' })
  })

  // Codex código r3 #3: la fila de Pro que se canceló se conserva (el historial de «Tu plan»), pero ya no cobra ni da acceso
  // (`origin.kind: 'NONE'`): el plan del negocio es Gratis, no Pro.
  describe('🔴 r3 #3: con origin NONE el plan es Gratis', () => {
    beforeEach(() => prismaMock.hybridContract.findFirst.mockResolvedValue(null))

    it('Pro cancelado con la fila retenida + v2 → planId FREE; planTier y state siguen contando el historial', async () => {
      prismaMock.venueFeature.findMany.mockResolvedValue([planProFeature({ active: false, endDate: new Date(Date.now() - DAY_MS) })])
      mockStripe.retrievePlanSubscription.mockResolvedValue(subSummary({ status: 'canceled' }))
      const estado = await getPlanState('venue_1')
      expect(estado).toMatchObject({ planTier: 'PRO', origin: { kind: 'NONE', tier: null } })
      expect(conElPlanDeLaV2(estado, v2())).toMatchObject({ planTier: 'PRO', planId: 'FREE', planName: 'Gratis' })
      // Con la v1 (o sin vigente), igual que hoy.
      expect(conElPlanDeLaV2(estado, { definition: definicionDePrueba() })).toEqual(estado)
      expect(conElPlanDeLaV2(estado, null)).toEqual(estado)
    })

    // Codex código r4 (E10): grandfathered o con el Básico contratado no están en Gratis (la misma regla que la oferta del Básico).
    it('🔴 r4: grandfathered sin fila de plan + v2 → planId null y planName sin tocar', async () => {
      prismaMock.venue.findUnique.mockResolvedValue({ id: 'venue_1', stripeCustomerId: 'cus_1', seatCapExempt: true })
      prismaMock.venueFeature.findMany.mockResolvedValue([])
      const estado = await getPlanState('venue_1')
      expect(estado).toMatchObject({ grandfathered: true, origin: { kind: 'NONE' }, planName: null })
      expect(conElPlanDeLaV2(estado, v2())).toMatchObject({ planId: null, planName: null })
      expect(conElPlanDeLaV2(estado, { definition: definicionDePrueba() })).toEqual(estado)
      expect(conElPlanDeLaV2(estado, null)).toEqual(estado)
    })

    it('🔴 r4: el Básico vigente sin fila de plan + v2 → planId null y planName sin tocar', async () => {
      prismaMock.venueFeature.findMany.mockResolvedValue([])
      prismaMock.hybridContract.findFirst.mockImplementation(async ({ where }: any) =>
        where.publication
          ? {
              publication: { name: 'Plan Básico', definition: { kind: 'FEATURES', basicPlan: true, terms: { price: 499 } } },
              grants: [{ id: 'g' }],
            }
          : null,
      )
      const estado = await getPlanState('venue_1')
      expect(estado).toMatchObject({ origin: { kind: 'NONE' }, basicPlan: { active: true }, planName: null })
      expect(conElPlanDeLaV2(estado, v2())).toMatchObject({ planId: null, planName: null })
      expect(conElPlanDeLaV2(estado, { definition: definicionDePrueba() })).toEqual(estado)
      expect(conElPlanDeLaV2(estado, null)).toEqual(estado)
    })

    it('r4: lo que cobra sigue ganando aunque el negocio sea grandfathered (el arreglo sólo toca «nada cobra»)', () => {
      const estado = { planTier: 'PRO', planName: 'Plan Avoqado Pro', grandfathered: true, origin: { kind: 'CLASSIC', tier: 'PRO' } }
      expect(conElPlanDeLaV2(estado, v2())).toMatchObject({ planId: 'PRO', planName: 'Pro Max' })
    })

    it('una cortesía vigente (COMP) conserva su tier: da acceso de verdad', async () => {
      prismaMock.venueFeature.findMany.mockResolvedValue([
        planProFeature({ stripeSubscriptionId: null, endDate: new Date(Date.now() + 10 * DAY_MS) }),
      ])
      const estado = await getPlanState('venue_1')
      expect(estado).toMatchObject({ origin: { kind: 'COMP', tier: 'PRO' } })
      expect(conElPlanDeLaV2(estado, v2())).toMatchObject({ planId: 'PRO', planName: 'Pro Max' })
    })

    it('un Pro clásico que cobra conserva su tier', async () => {
      prismaMock.venueFeature.findMany.mockResolvedValue([planProFeature()])
      mockStripe.retrievePlanSubscription.mockResolvedValue(subSummary())
      const estado = await getPlanState('venue_1')
      expect(estado).toMatchObject({ origin: { kind: 'CLASSIC', tier: 'PRO' } })
      expect(conElPlanDeLaV2(estado, v2())).toMatchObject({ planId: 'PRO' })
    })
  })

  // Codex código r1 #9: sin fila de plan pero con un contrato híbrido clásico de Premium, el lector ya sabe el tier (`origin.tier`).
  it('🔴 r1 #9: con una v2 y un contrato híbrido de Premium sin fila de plan → planId PREMIUM, no null', async () => {
    prismaMock.venueFeature.findMany.mockResolvedValue([])
    prismaMock.hybridContract.findFirst.mockResolvedValue(planContract({ planTier: 'PREMIUM' }))
    prismaMock.hybridPaymentPeriod.findFirst.mockResolvedValue(null)
    const estado = await getPlanState('venue_1')
    expect(estado).toMatchObject({ planTier: null, origin: { kind: 'CONTRACT', tier: 'PREMIUM' } })
    expect(conElPlanDeLaV2(estado, v2())).toMatchObject({ planTier: null, planId: 'PREMIUM', planName: 'Premium' })
    // Con la v1 (o sin vigente), igual que hoy.
    expect(conElPlanDeLaV2(estado, { definition: definicionDePrueba() })).toEqual(estado)
    expect(conElPlanDeLaV2(estado, null)).toEqual(estado)
  })

  // Codex código r2 #4: la entrega híbrida apaga la fila clásica de Pro que reemplaza pero la conserva; el contrato de Premium es el
  // que cobra (`origin.tier`) y es el plan del negocio, aunque `planTier` siga diciendo PRO por esa fila.
  it('🔴 r2 #4: fila vieja de Pro apagada + contrato de Premium que cobra, con una v2 → planId PREMIUM; sin origin, el planTier', async () => {
    prismaMock.venueFeature.findMany.mockResolvedValue([planProFeature({ active: false, endDate: new Date(Date.now() - DAY_MS) })])
    mockStripe.retrievePlanSubscription.mockResolvedValue(subSummary({ status: 'canceled' }))
    prismaMock.hybridContract.findFirst.mockResolvedValue(planContract({ planTier: 'PREMIUM' }))
    prismaMock.hybridPaymentPeriod.findFirst.mockResolvedValue(null)
    const estado = await getPlanState('venue_1')
    expect(estado).toMatchObject({ planTier: 'PRO', origin: { kind: 'CONTRACT', tier: 'PREMIUM' } })
    expect(conElPlanDeLaV2(estado, v2())).toMatchObject({ planTier: 'PRO', planId: 'PREMIUM', planName: 'Premium' })
    // Sólo `planTier` (sin origin o con origin sin tier): ese.
    expect(conElPlanDeLaV2({ ...estado, origin: undefined }, v2())).toMatchObject({ planId: 'PRO', planName: 'Pro Max' })
    expect(conElPlanDeLaV2({ ...estado, origin: { ...estado.origin!, tier: null } }, v2())).toMatchObject({ planId: 'PRO' })
    // Con la v1 (o sin vigente), igual que hoy.
    expect(conElPlanDeLaV2(estado, { definition: definicionDePrueba() })).toEqual(estado)
    expect(conElPlanDeLaV2(estado, null)).toEqual(estado)
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// Planes libres E9: «Tu plan» con la tarjeta guardada (§3.2). Sólo para mostrar: cada botón lo vuelve a decidir su ruta.
// ---------------------------------------------------------------------------------------------------------------------
describe('E9 · Tu plan con la tarjeta guardada', () => {
  const V = 'venue_1'
  const MIN = 60_000
  /** El plan termina el 4-ene a las 23:59 de Ciudad de México; hoy es el 28-dic a las 9:20. */
  const FIN = new Date('2027-01-05T05:59:00.000Z')
  const HOY = new Date('2026-12-28T15:20:00.000Z')
  const TRAS_EL_FIN = new Date(FIN.getTime() + 4 * MIN)
  const ganador = (o: Record<string, unknown> = {}) => ({
    fuente: 'LOCAL',
    tipo: 'PRUEBA',
    contratoId: 'clocal0000000000000prueba',
    planId: 'PRO',
    planName: 'Pro',
    rango: 2,
    baseTier: null,
    featureCodes: [],
    seatCap: null,
    finDeCobertura: FIN,
    finDeGracia: new Date(FIN.getTime() + 3 * DAY_MS),
    ...o,
  })
  const apunte = (o: Record<string, unknown> = {}) => ({
    id: 'capunte00000000000000001',
    estado: 'PENDIENTE',
    planId: 'PRO',
    intervalo: 'MONTHLY',
    importeCents: 115884,
    tarjetaMarca: 'visa',
    tarjetaUltimos4: '2761',
    purchaseId: null,
    publicationId: 'cpub00000000000000000pro1',
    ofertaNumero: 4,
    updatedAt: new Date('2026-12-20T18:00:00.000Z'),
    revision: 1,
    ...o,
  })
  /** B2-S2: la versión 4 que guardó el apunte, con su lista mensual y la anual (la que cobraría «Paga 12 meses»). */
  const LISTAS_DE_LA_4 = { PRO: 'cpub00000000000000000pro1', 'PRO:YEARLY': 'cpub0000000000000000pro1y' }
  const conLaVersion4 = (definition = definicionV2DePrueba(), hybridPublicationIds: Record<string, string> = LISTAS_DE_LA_4) => {
    const version = { id: 'cver4', number: 4, status: 'PUBLISHED', definition, hybridPublicationIds }
    ;(prismaMock.planOfferVersion.findFirst as jest.Mock).mockResolvedValue(version)
    // B4 P6: el nombre de lo que se cobra sale de la versión que ella autorizó, por su número (`nombresDeLasObligaciones`).
    ;(prismaMock.planOfferVersion.findMany as jest.Mock).mockResolvedValue([version])
  }
  const manda = (p: Record<string, unknown> | null) =>
    mockNuevos.mockImplementation(async (ids: string[]) => new Map(p ? ids.map(id => [id, p]) : []))
  /**
   * Ola E r4: la tarjeta guardada como obligación del estado común. Pendiente o cobrándose, se cobra al fin de `loQueVence`; en FALLO o
   * REVISAR de este ciclo, su fecha y sus 3 días (la regla real, con el ciclo, la prueba `planQueManda.test.ts`).
   */
  const conApunte = (a: Record<string, any>) =>
    mockObligacion.mockImplementation(async (v: { fin: Date | null }) => {
      const enDuda = a.estado === 'FALLO' || a.estado === 'REVISAR'
      return {
        tipo: 'APUNTE',
        id: a.id,
        revision: a.revision,
        planId: a.planId,
        ofertaNumero: a.ofertaNumero,
        intervalo: a.intervalo,
        importeCents: a.importeCents,
        seCobraEl: v.fin,
        hasta: enDuda && v.fin ? new Date(v.fin.getTime() + 3 * DAY_MS) : null,
        sigueHasta: a.estado === 'PENDIENTE' ? v.fin : null,
        estado: a.estado === 'PENDIENTE' ? 'AL_DIA' : a.estado,
        apunte: a,
      }
    })
  /** Ola E r4: la suscripción v2 que cobra (su periodo termina en FIN, por default). */
  const conSuscripcion = (o: Record<string, unknown> = {}) =>
    mockObligacion.mockResolvedValue({
      tipo: 'SUSCRIPCION',
      id: 'chibrido0000000000000001',
      revision: 1,
      planId: 'PRO',
      ofertaNumero: 4,
      intervalo: 'YEARLY',
      importeCents: null,
      seCobraEl: FIN,
      hasta: new Date(FIN.getTime() + 3 * DAY_MS),
      sigueHasta: FIN,
      estado: 'AL_DIA',
      stripeSubscriptionId: 'sub_v2',
      ...o,
    })
  const conContrato = (c: Record<string, unknown> | null) =>
    // `planContractOrigin` (con `include`) sólo ve contratos con tier: el v2 no lo tiene. El de E9 se lee con `select`, sin baja programada.
    prismaMock.hybridContract.findFirst.mockImplementation((async (a: { select?: unknown; where?: { cancelAt?: unknown } }) =>
      a.select && !(a.where?.cancelAt === null && c?.cancelAt) ? c : null) as never)
  /** Lo que «Tu plan» agrega: apagado, o sin una v2 vigente, nada de esto viene en la respuesta. */
  const LOS_DE_TU_PLAN = [
    'cobroAlVencer',
    'pagoManual',
    'botones',
    'puedeElegirOtroPlan',
    'planDeLaTarjeta',
    'subeA',
    'mensajeDelCobro',
    'cobroFallido',
  ]
  /** El texto de «Pagar por transferencia» y «Ya te pagué» con una tarjeta automática viva (spec §3.4). */
  const CON_TARJETA = 'Tienes tarjeta automática. Para pagar por transferencia, quítala: se deja de cobrar al terminar tu mes pagado'
  // Sólo quien pinta «Tu plan» (GET /plan y el MCP) lo pide: los demás lectores del estado no pagan estas lecturas.
  const estado = async () => {
    const e = await getPlanState(V, { degradar: true, conBotones: true })
    // B2-S2: «Paga 12 meses» sale justo cuando el SERVIDOR dice por dónde se paga.
    expect(!!e.botones?.includes('PAGA_12_MESES')).toBe(!!e.pagaDoce)
    return e
  }

  beforeEach(() => {
    jest.useFakeTimers({ now: HOY, doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask', 'setTimeout', 'clearTimeout'] })
    prismaMock.venue.findUnique.mockResolvedValue({
      id: V,
      stripeCustomerId: null,
      stripePaymentMethodId: null,
      conContratosNuevos: true,
      seatCapExempt: false,
      organization: { seatCapExempt: false },
      timezone: 'America/Mexico_City',
    })
    prismaMock.venueFeature.findMany.mockResolvedValue([])
    prismaMock.contratoLocal.findUnique.mockResolvedValue({ endsAt: FIN })
    prismaMock.cobroAlVencer.findFirst.mockResolvedValue(null)
    ;(prismaMock.planOfferPointer.findUnique as jest.Mock).mockResolvedValue(punteroA('cver4', 4, definicionV2DePrueba()))
    conContrato(null)
    manda(ganador())
    mockClabe.mockReturnValue({ beneficiario: 'b', clabe: 'c', rfc: 'r', banco: 'x' })
    mockEstrenado = { estrenadoEn: new Date('2026-12-01T00:00:00Z') }
    mockIntentos.mockResolvedValue({ intentos: [], total: 0 })
    mockSube.mockReset().mockResolvedValue(null)
    mockViva.mockReset()
    mockReemplaza.mockReset().mockResolvedValue(null)
    mockPuede.mockReset().mockResolvedValue(true)
    // La fecha en que E12 cobra (`loQueVence(...).fin`): sin cadena, el mismo fin de la cobertura.
    mockVence.mockReset().mockResolvedValue({ fin: FIN, alFin: null })
    mockObligacion.mockReset()
    conLaVersion4()
    mockListos = true
  })
  afterEach(() => {
    jest.useRealTimers()
    mockNuevos.mockReset()
    ;(prismaMock.planOfferPointer.findUnique as jest.Mock).mockReset()
    prismaMock.hybridContract.findFirst.mockReset()
    prismaMock.cobroAlVencer.findFirst.mockReset()
  })

  it('con tarjeta guardada: el apunte con «se cobra el» = el fin de la cobertura, «Tu tarjeta ••2761…», Quitar y Cambiar; sin GUARDAR_TARJETA', async () => {
    conApunte(apunte())
    const e = await estado()
    expect(e.cobroAlVencer).toEqual({
      estado: 'PENDIENTE',
      planName: 'Pro',
      intervalo: 'MONTHLY',
      marca: 'visa',
      ultimos4: '2761',
      seCobraEl: FIN.toISOString(),
      importeCents: 115884,
      // Ola r6 (C): lo que manda «Paga 12 meses» al confirmar.
      apunteId: 'capunte00000000000000001',
      revision: 1,
    })
    expect(e.mensajeDelCobro).toBe('Tu tarjeta ••2761 se cobrará al terminar tu plan, el 4-ene')
    expect(e.botones).toEqual(['TRANSFERENCIA', 'YA_TE_PAGUE', 'HABLAR', 'PAGA_12_MESES', 'QUITAR_TARJETA', 'CAMBIAR_TARJETA'])
    // «Cambiar tarjeta» va por `/preparar`, que sólo acepta el plan que TERMINA la cobertura (Important #2).
    expect(e.planDeLaTarjeta).toEqual({ planId: 'PRO', planName: 'Pro' })
    // B2-S2: el anual de la MISMA versión del apunte (la que cobra `cambiarIntervalo`), con IVA.
    expect(e.pagaDoce).toEqual({ via: 'APUNTE', planId: 'PRO', planName: 'Pro', importeCents: 1158840 })
    expect(e.botones).not.toContain('GUARDAR_TARJETA')
    expect(e.botones).not.toContain('PAGAR_CON_TARJETA')
    // Ola E r4: lo que autorizó pagar, para que el panel lo diga aparte de lo que usa hoy (B2).
    expect(e.obligacion).toEqual({
      tipo: 'APUNTE',
      // B2-S2 (Codex d3 plan r1 #2): su identidad, la que «Quitar tarjeta» manda de vuelta.
      id: 'capunte00000000000000001',
      revision: 1,
      planId: 'PRO',
      planName: 'Pro',
      intervalo: 'MONTHLY',
      // Ola r5 (D): lo que paga, con IVA (el del apunte).
      importeCents: 115884,
      estado: 'AL_DIA',
      seCobraEl: FIN.toISOString(),
      hasta: null,
      // B4 P6: hasta cuándo llega lo que ya pagó de ESE plan.
      sigueHasta: FIN.toISOString(),
    })
  })

  it('un prepago confirmado después del apunte cambia «se cobra el» sin tocar el apunte', async () => {
    conApunte(apunte())
    expect((await estado()).cobroAlVencer?.seCobraEl).toBe(FIN.toISOString())

    const FIN_DEL_PREPAGO = new Date('2027-02-04T05:59:00.000Z')
    manda(ganador({ tipo: 'PREPAGO', finDeCobertura: FIN_DEL_PREPAGO }))
    mockVence.mockResolvedValue({ fin: FIN_DEL_PREPAGO, alFin: null })
    const e = await estado()
    expect(e.cobroAlVencer?.seCobraEl).toBe(FIN_DEL_PREPAGO.toISOString())
    expect(e.mensajeDelCobro).toBe('Tu tarjeta ••2761 se cobrará al terminar tu plan, el 3-feb')
    expect(prismaMock.cobroAlVencer.update).not.toHaveBeenCalled()
    expect(prismaMock.cobroAlVencer.updateMany).not.toHaveBeenCalled()
  })

  it('menor #4: «se cobra el» es la fecha en que E12 cobra (`loQueVence(...).fin`), también con un prepago que empieza en la gracia', async () => {
    conApunte(apunte())
    // La cobertura de hoy termina el 4-ene; un prepago ya pagado empieza el 6-ene (dentro de la gracia) y termina el 3-feb: la tarjeta
    // se cobra al terminar la cadena, como `cobrar.service.ts`.
    const FIN_DE_LA_CADENA = new Date('2027-02-04T05:59:00.000Z')
    mockVence.mockResolvedValue({ fin: FIN_DE_LA_CADENA, alFin: ganador({ tipo: 'PREPAGO' }) })
    const e = await estado()
    expect(e.cobroAlVencer?.seCobraEl).toBe(FIN_DE_LA_CADENA.toISOString())
    expect(e.mensajeDelCobro).toBe('Tu tarjeta ••2761 se cobrará al terminar tu plan, el 3-feb')
    // UNA lectura del plan para los botones y la fecha, y degradando (sólo se muestra).
    expect(mockVence).toHaveBeenCalledTimes(1)
    expect(mockVence).toHaveBeenCalledWith(V, expect.any(Date), expect.anything(), { degradar: true })
  })

  it('Important #2: una cortesía sobre un prepago con tarjeta guardada: «Cambiar tarjeta» lleva el plan que acepta `/preparar`', async () => {
    manda(ganador({ tipo: 'CORTESIA', contratoId: 'clocal00000000000cortesia', planId: 'PREMIUM', planName: 'Premium', rango: 3 }))
    mockVence.mockResolvedValue({ fin: FIN, alFin: ganador({ tipo: 'PREPAGO', planId: 'PRO', planName: 'Pro' }) })
    conApunte(apunte())
    const e = await estado()
    expect(e.botones).toContain('CAMBIAR_TARJETA')
    // El del apunte (lo que autorizó pagar), no el que manda hoy (Premium): si no, 409 CAMBIO_SE_COBRA_HOY.
    expect(e.planDeLaTarjeta).toEqual({ planId: 'PRO', planName: 'Pro' })
    expect(e.planId).not.toBe('PRO')
  })

  it('ola E r4 (b1e r2 #4): Básico con su tarjeta y una cortesía Premium MÁS LARGA encima: «Cambiar tarjeta» sigue siendo del Básico', async () => {
    const FIN_CORTESIA = new Date(FIN.getTime() + 31 * DAY_MS)
    manda(ganador({ tipo: 'CORTESIA', contratoId: 'clocal00000000000cortesia', planId: 'PREMIUM', planName: 'Premium', rango: 3 }))
    // La cortesía termina la cobertura (alFin); la tarjeta guardada es del Básico y se cobra cuando la cobertura termina.
    mockVence.mockResolvedValue({ fin: FIN_CORTESIA, alFin: ganador({ tipo: 'CORTESIA', planId: 'PREMIUM', planName: 'Premium' }) })
    conApunte(apunte({ planId: 'BASICO_2', importeCents: 57884, publicationId: 'cpub0000000000000basico02' }))
    const e = await estado()
    expect(e.botones).toContain('CAMBIAR_TARJETA')
    expect(e.planDeLaTarjeta).toEqual({ planId: 'BASICO_2', planName: 'Básico' })
    expect(e.cobroAlVencer).toMatchObject({ planName: 'Básico', seCobraEl: FIN_CORTESIA.toISOString(), importeCents: 57884 })
    expect(e.mensajeDelCobro).toBe('Tu tarjeta ••2761 se cobrará al terminar tu plan, el 4-feb')
  })

  it('menor #10 (B4 P6): el nombre de lo que se cobra sale de la versión que ella autorizó, nunca el de hoy ni el id crudo', async () => {
    const def = definicionV2DePrueba()
    // Su versión lo llamaba «Básico de antes»; la de hoy, «Básico».
    const suya = { ...def, planes: def.planes.map(p => (p.id === 'BASICO_2' ? { ...p, displayName: 'Básico de antes' } : p)) }
    conLaVersion4(suya)
    conApunte(apunte({ planId: 'BASICO_2', publicationId: 'cpub0000000000000basico02' }))
    const conTarjeta = await estado()
    expect(conTarjeta.cobroAlVencer?.planName).toBe('Básico de antes')
    expect(conTarjeta.obligacion?.planName).toBe('Básico de antes')
    expect(prismaMock.planOfferVersion.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { number: { in: [4] }, status: { in: ['PUBLISHED', 'SUPERSEDED'] } }, take: 1 }),
    )

    // Su suscripción, aunque sea la que manda: el contratado. «Paga 12 meses» compra el de hoy, con su nombre de hoy.
    manda(
      ganador({ fuente: 'HIBRIDO', tipo: 'SUSCRIPCION', contratoId: 'chibrido0000000000000001', planId: 'BASICO_2', planName: 'Básico' }),
    )
    conSuscripcion({ planId: 'BASICO_2', intervalo: 'MONTHLY' })
    const conSuya = await estado()
    expect(conSuya.obligacion?.planName).toBe('Básico de antes')
    expect(conSuya.pagaDoce).toMatchObject({ via: 'COMPRA', planName: 'Básico' })

    // Sin su versión (o ilegible): ni el de hoy, que ella no vio, ni el id crudo.
    ;(prismaMock.planOfferVersion.findMany as jest.Mock).mockResolvedValue([])
    expect((await estado()).obligacion?.planName).toBe('Tu plan')
  })

  it('B2-S2: «Paga 12 meses» del apunte cobra el anual de SU versión; si esa versión no tiene anual, no se ofrece', async () => {
    conApunte(apunte())
    const suya = definicionV2DePrueba()
    // Su versión vendía el anual en otro precio (neto 8,620.69 + IVA = 10,000.00).
    Object.assign(suya.planes.find(p => p.id === 'PRO')!.annual!, { netCents: 862069, grossCents: 1000000 })
    conLaVersion4(suya)
    expect((await estado()).pagaDoce).toMatchObject({ via: 'APUNTE', importeCents: 1000000 })
    conLaVersion4(definicionV2DePrueba(), { PRO: 'cpub00000000000000000pro1' })
    const sinAnual = await estado()
    expect(sinAnual.botones).not.toContain('PAGA_12_MESES')
    expect(sinAnual.pagaDoce).toBeNull()
  })

  it('con cobertura y sin tarjeta: GUARDAR_TARJETA (se cobra al terminar), nunca Quitar ni Pagar ahora', async () => {
    const e = await estado()
    expect(e.pagaDoce).toEqual({ via: 'GUARDAR', planId: 'PRO', planName: 'Pro', importeCents: null })
    expect(e.cobroAlVencer).toBeNull()
    expect(e.mensajeDelCobro).toBeNull()
    expect(e.botones).toEqual(['GUARDAR_TARJETA', 'TRANSFERENCIA', 'YA_TE_PAGUE', 'HABLAR', 'PAGA_12_MESES'])
  })

  it('sin CLABE no hay TRANSFERENCIA; «Ya te pagué» y «Hablar con alguien» siempre; los avisos de la dueña tal cual', async () => {
    mockClabe.mockReturnValue(null)
    const aviso = { id: 'cintento', folio: 'F-1', motivo: 'RENOVAR', estado: 'AVISADO', planName: 'Pro', importeCents: 115884 }
    mockIntentos.mockResolvedValue({ intentos: [aviso], total: 1 })
    const e = await estado()
    expect(e.botones).not.toContain('TRANSFERENCIA')
    expect(e.botones).toEqual(expect.arrayContaining(['YA_TE_PAGUE', 'HABLAR']))
    expect(e.pagoManual).toEqual({ transferenciaDisponible: false, intentos: [aviso], conTarjetaAutomatica: null })
    expect(mockIntentos).toHaveBeenCalledWith(V)
  })

  // Planes libres B (founder, 20-dic, «b»: al prender, sólo tarjeta): sin el registro de depósitos estrenado no hay transferencia.
  describe('B · sin transferencia al prender (registro de depósitos sin estrenar)', () => {
    beforeEach(() => {
      mockEstrenado = null
    })

    it('ni «Transferencia» ni «Ya te pagué», aunque haya CLABE; la tarjeta y «Hablar con alguien» siguen', async () => {
      const e = await estado()
      expect(e.botones).toEqual(['GUARDAR_TARJETA', 'HABLAR', 'PAGA_12_MESES'])
      expect(e.pagoManual).toEqual({ transferenciaDisponible: false, intentos: [], conTarjetaAutomatica: null })
    })

    it('con tarjeta automática no le dice «Para pagar por transferencia, quítala»', async () => {
      manda(ganador({ tipo: 'CORTESIA', contratoId: 'clocal00000000000cortesia', planId: 'PREMIUM', planName: 'Premium', rango: 3 }))
      conSuscripcion({ intervalo: 'MONTHLY' })
      const e = await estado()
      expect(e.botones).toEqual(['HABLAR', 'PAGA_12_MESES', 'QUITAR_TARJETA', 'CAMBIAR_TARJETA'])
      expect(e.pagoManual?.conTarjetaAutomatica).toBeNull()
    })
  })

  it('una tarjeta anual guardada no ofrece «Paga 12 meses» otra vez (mismo plan, mismo intervalo)', async () => {
    conApunte(apunte({ intervalo: 'YEARLY', importeCents: 1158840 }))
    expect((await estado()).botones).not.toContain('PAGA_12_MESES')
  })

  it('cobrándose: sólo Hablar y Quitar (la ruta decide si llega a tiempo); ni transferencia ni «Ya te pagué» (menor #9)', async () => {
    conApunte(apunte({ estado: 'COBRANDO' }))
    const e = await estado()
    expect(e.botones).toEqual(['HABLAR', 'QUITAR_TARJETA'])
    expect(e.mensajeDelCobro).toBeNull()
    expect(e.cobroFallido).toBeNull()
  })

  it('la tarjeta no se pudo cobrar en este ciclo (sus 3 días): «No pudimos cobrar…» con Pagar ahora y Quitar', async () => {
    jest.setSystemTime(TRAS_EL_FIN)
    conApunte(apunte({ estado: 'FALLO', updatedAt: new Date(FIN.getTime() + 2 * MIN) }))
    const e = await estado()
    expect(e.mensajeDelCobro).toBe('No pudimos cobrar tu tarjeta el 4-ene. Tienes hasta el 7-ene')
    // Ola r3 #8: las mismas dos fechas, para el bot (sin otro cálculo).
    expect(e.cobroFallido).toEqual({ el: FIN.toISOString(), hasta: new Date(FIN.getTime() + 3 * DAY_MS).toISOString() })
    expect(e.botones).toEqual(['PAGAR_AHORA', 'TRANSFERENCIA', 'YA_TE_PAGUE', 'HABLAR', 'QUITAR_TARJETA'])
    expect(e.cobroAlVencer).toMatchObject({ estado: 'FALLO', seCobraEl: FIN.toISOString() })
  })

  it('un plazo que acaba a las 0:00 del 8 se escribe «hasta el 7»; el de la API sigue crudo', async () => {
    const fin = new Date('2027-01-05T06:00:00.000Z')
    jest.setSystemTime(new Date(fin.getTime() + 4 * MIN))
    mockVence.mockResolvedValue({ fin, alFin: null })
    conApunte(apunte({ estado: 'FALLO', updatedAt: new Date(fin.getTime() + 2 * MIN) }))
    const e = await estado()
    expect(e.mensajeDelCobro).toBe('No pudimos cobrar tu tarjeta el 5-ene. Tienes hasta el 7-ene')
    expect(e.cobroFallido?.hasta).toBe('2027-01-08T06:00:00.000Z')
  })

  it('B4 P6: Avoqado no hizo el cobro (REVISAR): las mismas fechas y botones, sin echarle la culpa a su tarjeta', async () => {
    jest.setSystemTime(TRAS_EL_FIN)
    conApunte(apunte({ estado: 'REVISAR', updatedAt: new Date(FIN.getTime() + 2 * MIN) }))
    const e = await estado()
    expect(e.mensajeDelCobro).toBe('No se hizo el cobro de tu plan del 4-ene. Tienes hasta el 7-ene para pagarlo')
    expect(e.cobroFallido).toEqual({ el: FIN.toISOString(), hasta: new Date(FIN.getTime() + 3 * DAY_MS).toISOString() })
    expect(e.botones).toEqual(['PAGAR_AHORA', 'TRANSFERENCIA', 'YA_TE_PAGUE', 'HABLAR', 'QUITAR_TARJETA'])
  })

  it('un FALLO de un ciclo anterior no se paga aquí: en la gracia, Pagar con tarjeta', async () => {
    jest.setSystemTime(TRAS_EL_FIN)
    // Su compra es de un ciclo anterior: el estado común no lo cuenta como obligación de hoy.
    mockObligacion.mockResolvedValue(null)
    const e = await estado()
    expect(e.cobroAlVencer).toBeNull()
    expect(e.mensajeDelCobro).toBeNull()
    expect(e.botones).toEqual(['PAGAR_CON_TARJETA', 'TRANSFERENCIA', 'YA_TE_PAGUE', 'HABLAR', 'PAGA_12_MESES'])
    expect(e.pagaDoce).toEqual({ via: 'PAGAR_HOY', planId: 'PRO', planName: 'Pro', importeCents: null })
  })

  describe('plan v2 con tarjeta (híbrido)', () => {
    const anual = { definition: { terms: { interval: 'YEARLY' } } }
    const mensual = { definition: { terms: { interval: 'MONTHLY' } } }
    const CONTRATO = { id: 'chibrido0000000000000001', cancelAt: null, stripeSubscriptionId: 'sub_v2', planId: 'PRO', publication: anual }
    beforeEach(() => manda(ganador({ fuente: 'HIBRIDO', tipo: 'SUSCRIPCION', contratoId: CONTRATO.id })))

    it('con su renovación anual viva: Quitar y Cambiar, sin «Pagar con tarjeta», «Guardar» ni «Paga 12 meses» del mismo plan', async () => {
      conContrato(CONTRATO)
      conSuscripcion()
      const e = await estado()
      expect(e.botones).toEqual(['TRANSFERENCIA', 'YA_TE_PAGUE', 'HABLAR', 'QUITAR_TARJETA', 'CAMBIAR_TARJETA'])
      expect(e.cobroAlVencer).toBeNull()
      expect(e.obligacion).toMatchObject({ tipo: 'SUSCRIPCION', planId: 'PRO', intervalo: 'YEARLY', seCobraEl: FIN.toISOString() })
    })

    it('ola E r4 (b1e r2 #5): con una cortesía encima de su suscripción, la tarjeta sigue automática (Quitar y Cambiar, sin Guardar)', async () => {
      manda(ganador({ tipo: 'CORTESIA', contratoId: 'clocal00000000000cortesia', planId: 'PREMIUM', planName: 'Premium', rango: 3 }))
      conSuscripcion({ intervalo: 'MONTHLY' })
      const e = await estado()
      expect(e.botones).toEqual(['TRANSFERENCIA', 'YA_TE_PAGUE', 'HABLAR', 'PAGA_12_MESES', 'QUITAR_TARJETA', 'CAMBIAR_TARJETA'])
      expect(e.pagaDoce).toMatchObject({ via: 'COMPRA', planId: 'PRO', importeCents: null })
      expect(e.pagoManual?.conTarjetaAutomatica).toBe(CON_TARJETA)
      // «Paga 12 meses» del plan que COBRA (la ruta de cotizar reemplaza esa suscripción), no el de la cortesía.
      expect(e.planDeLaTarjeta).toEqual({ planId: 'PRO', planName: 'Pro' })
    })

    it('ola E r4 (Astra camino 2): su renovación no pasó DURANTE la cortesía: «Pagar ahora» en sus 3 días, con las fechas de su periodo', async () => {
      jest.setSystemTime(TRAS_EL_FIN)
      manda(ganador({ tipo: 'CORTESIA', contratoId: 'clocal00000000000cortesia', planId: 'PREMIUM', planName: 'Premium', rango: 3 }))
      conSuscripcion({ estado: 'FALLO' })
      mockViva.mockResolvedValue(true)
      const e = await estado()
      expect(e.botones).toEqual(['PAGAR_AHORA', 'TRANSFERENCIA', 'YA_TE_PAGUE', 'HABLAR', 'QUITAR_TARJETA'])
      expect(e.mensajeDelCobro).toBe('No pudimos cobrar tu tarjeta el 4-ene. Tienes hasta el 7-ene')
    })

    it('ruling #5: con la tarjeta automática viva, Transferencia y «Ya te pagué» dicen que hay que quitarla (Quitar = baja al fin del mes)', async () => {
      conContrato(CONTRATO)
      conSuscripcion()
      const e = await estado()
      expect(e.pagoManual?.conTarjetaAutomatica).toBe(CON_TARJETA)
      expect(e.botones).toEqual(expect.arrayContaining(['TRANSFERENCIA', 'YA_TE_PAGUE', 'QUITAR_TARJETA']))
    })

    it('ruling #3: con la mensual viva, «Paga 12 meses» del mismo plan (la ruta de cotizar cambia el intervalo con crédito)', async () => {
      conContrato({ ...CONTRATO, publication: mensual })
      conSuscripcion({ intervalo: 'MONTHLY' })
      const e = await estado()
      // B4 P6: y «Cambiar tarjeta», que se cambia en «Métodos de pago» («Predeterminado» mueve también su suscripción).
      expect(e.botones).toEqual(['TRANSFERENCIA', 'YA_TE_PAGUE', 'HABLAR', 'PAGA_12_MESES', 'QUITAR_TARJETA', 'CAMBIAR_TARJETA'])
      expect(e.planDeLaTarjeta).toEqual({ planId: 'PRO', planName: 'Pro' })
    })

    it('ya no se renueva (quitó la tarjeta): Guardar tarjeta para que se cobre al terminar; la transferencia vuelve', async () => {
      conContrato({ ...CONTRATO, cancelAt: FIN })
      const e = await estado()
      expect(e.botones).toEqual(['GUARDAR_TARJETA', 'TRANSFERENCIA', 'YA_TE_PAGUE', 'HABLAR', 'PAGA_12_MESES'])
      expect(e.pagoManual?.conTarjetaAutomatica).toBeNull()
    })

    it('E9 ronda 2 (spec ~328): renovación fallida con la suscripción viva: Pagar ahora, Hablar y Quitar tarjeta; transferencia y «Ya te pagué» dicen «primero quita tu tarjeta»', async () => {
      jest.setSystemTime(TRAS_EL_FIN)
      conContrato(CONTRATO)
      conSuscripcion({ estado: 'FALLO' })
      mockViva.mockResolvedValue(true)
      const e = await estado()
      // ruling #6: con la espera corta de «Tu plan» (5 s, sin reintentos), no la de 15 s de la compra.
      expect(mockViva).toHaveBeenCalledWith('sub_v2', { timeout: 5_000, maxNetworkRetries: 0 })
      expect(e.mensajeDelCobro).toBe('No pudimos cobrar tu tarjeta el 4-ene. Tienes hasta el 7-ene')
      expect(e.cobroFallido).toEqual({ el: FIN.toISOString(), hasta: new Date(FIN.getTime() + 3 * DAY_MS).toISOString() })
      expect(e.botones).toEqual(['PAGAR_AHORA', 'TRANSFERENCIA', 'YA_TE_PAGUE', 'HABLAR', 'QUITAR_TARJETA'])
      // Quitarla anula la factura y cancela la suscripción (como el corte); hasta entonces la transferencia no se mezcla con la tarjeta.
      expect(e.pagoManual?.conTarjetaAutomatica).toBe(
        'Para pagar por transferencia, primero quita tu tarjeta: no volveremos a intentar el cobro',
      )
    })

    it('🔴 E8: la cobranza de Stripe ya la canceló (GRACE_PERIOD): nunca Pagar ahora; Pagar con tarjeta', async () => {
      jest.setSystemTime(TRAS_EL_FIN)
      conContrato(CONTRATO)
      conSuscripcion({ estado: 'FALLO' })
      mockViva.mockResolvedValue(false)
      const e = await estado()
      expect(e.botones).not.toContain('PAGAR_AHORA')
      expect(e.botones).toEqual(['PAGAR_CON_TARJETA', 'TRANSFERENCIA', 'YA_TE_PAGUE', 'HABLAR', 'PAGA_12_MESES'])
      // Ola r5 (A): cancelada por la cobranza de Stripe en sus 3 días, sigue siendo el cobro que no pasó (nunca «Se renueva el …»).
      expect(e.mensajeDelCobro).toBe('No pudimos cobrar tu tarjeta el 4-ene. Tienes hasta el 7-ene')
      // Ya no hay tarjeta automática: la transferencia se ofrece normal.
      expect(e.pagoManual?.conTarjetaAutomatica).toBeNull()
    })

    it('ola r3 (revisión, #3): el bot da a Stripe UN presupuesto para toda la lectura: una renovación que no contesta se corta en él', async () => {
      jest.setSystemTime(TRAS_EL_FIN)
      // El contrato v2 completo (también para el origen de «Tu plan»: coherencia #4), en sus 3 días.
      prismaMock.hybridContract.findFirst.mockResolvedValue({
        ...CONTRATO,
        venueId: V,
        planTier: null,
        revision: 2,
        paidThrough: FIN,
        endedAt: null,
        purchase: { lastIssue: null },
      } as never)
      conSuscripcion({ estado: 'FALLO' })
      // Stripe colgado: nunca contesta (ni respeta su propio timeout).
      mockViva.mockReturnValue(new Promise(() => {}))
      const inicio = performance.now()
      const e = await getPlanState(V, { degradar: true, conBotones: true, stripeTimeoutMs: 200 })
      // Con los 5 s de «Tu plan» después de los 3 s de la lectura clásica, el bot (tope 8 s) se pasaba; ahora cabe en lo que le queda.
      expect(performance.now() - inicio).toBeLessThan(2_000)
      expect(mockViva).toHaveBeenCalledWith('sub_v2', { timeout: 200, maxNetworkRetries: 0 })
      expect(e.botones).toEqual(['TRANSFERENCIA', 'YA_TE_PAGUE', 'HABLAR'])
      // Ola r5 (F1): sin respuesta de Stripe, el cobro que no pasó sale de la obligación; el bot nunca dice «Se renueva el» una fecha
      // que ya pasó (su contrato v2 en sus 3 días, sin plan local).
      expect(e.cobroFallido).toEqual({ el: FIN.toISOString(), hasta: new Date(FIN.getTime() + 3 * DAY_MS).toISOString() })
      const bot = renderPlan({ venueId: V, venueName: 'Café de Prueba', timezone: 'America/Mexico_City', now: TRAS_EL_FIN } as DataScope, {
        ...e,
        planesLibres: true,
      }).text
      expect(bot).not.toMatch(/Se renueva|Tu primer cobro/)
      expect(bot).toMatch(/No pudimos cobrar tu tarjeta el 4-ene(-2027)?. Tienes hasta el 7-ene(-2027)?./)
    })

    it('si Stripe no contesta a tiempo: ni Pagar ahora ni Pagar con tarjeta (no se sabe si sigue viva)', async () => {
      jest.setSystemTime(TRAS_EL_FIN)
      conContrato(CONTRATO)
      conSuscripcion({ estado: 'FALLO' })
      mockViva.mockRejectedValue(new Error('Stripe tardó más de 5 s'))
      const e = await estado()
      expect(e.botones).toEqual(['TRANSFERENCIA', 'YA_TE_PAGUE', 'HABLAR'])
      // Sin saber si sigue viva, ningún texto que dependa de ella (la ruta de la transferencia decide).
      expect(e.pagoManual?.conTarjetaAutomatica).toBeNull()
    })
  })

  // B4 P6: se le devolvió su último cobro y la suscripción sigue viva en Stripe. Hoy no manda ningún plan, pero se le va a cobrar: lo ve y lo
  // puede quitar.
  describe('(B4 P6) sin plan que mande y con su suscripción v2 viva', () => {
    beforeEach(() => {
      manda(null)
      mockVence.mockResolvedValue({ fin: null, alFin: null })
      // Aunque haya probado una función de otro plan.
      mockSube.mockResolvedValue({ planId: 'PREMIUM', planName: 'Premium' })
    })

    it.each([
      ['AL_DIA', ['TRANSFERENCIA', 'YA_TE_PAGUE', 'HABLAR', 'QUITAR_TARJETA']],
      ['COBRANDO', ['HABLAR', 'QUITAR_TARJETA']],
    ])('%s: la enseña con su fecha, y de tarjeta sólo «Quitar tarjeta»', async (suEstado, botones) => {
      conSuscripcion({ intervalo: 'MONTHLY', estado: suEstado })
      const e = await estado()
      expect(e.obligacion).toMatchObject({
        tipo: 'SUSCRIPCION',
        planId: 'PRO',
        planName: 'Pro',
        intervalo: 'MONTHLY',
        estado: suEstado,
        seCobraEl: FIN.toISOString(),
      })
      expect(e.botones).toEqual(botones)
      expect(e).toMatchObject({ planDeLaTarjeta: null, pagaDoce: null, subeA: null, mensajeDelCobro: null, pasaAGratisEl: null })
    })

    it('AL_DIA: para pagar por transferencia, primero quita la tarjeta (sin prometer «tu mes pagado»: ya se le devolvió)', async () => {
      conSuscripcion()
      expect((await estado()).pagoManual?.conTarjetaAutomatica).toBe(
        'Para pagar por transferencia, primero quita tu tarjeta: no volveremos a intentar el cobro',
      )
    })

    it.each([
      ['sigue viva', true, ['PAGAR_AHORA', 'TRANSFERENCIA', 'YA_TE_PAGUE', 'HABLAR', 'QUITAR_TARJETA']],
      ['Stripe ya la canceló', false, ['PAGAR_CON_TARJETA', 'TRANSFERENCIA', 'YA_TE_PAGUE', 'HABLAR', 'SUBE_A']],
    ])('su siguiente cobro tampoco pasó y %s: lo mismo que se ofrece con plan', async (_, viva, botones) => {
      jest.setSystemTime(TRAS_EL_FIN)
      conSuscripcion({ estado: 'FALLO' })
      mockViva.mockResolvedValue(viva)
      const e = await estado()
      expect(e.mensajeDelCobro).toBe('No pudimos cobrar tu tarjeta el 4-ene. Tienes hasta el 7-ene')
      expect(e.botones).toEqual(botones)
      expect(e.planDeLaTarjeta).toBeNull()
    })

    it('una tarjeta guardada sin plan que la cubra no se enseña (ni se cobra ni se puede cambiar): el Gratis de hoy', async () => {
      conApunte(apunte())
      const e = await estado()
      expect(e.botones).toEqual(['PAGAR_CON_TARJETA', 'TRANSFERENCIA', 'YA_TE_PAGUE', 'HABLAR', 'SUBE_A'])
      expect(e).toMatchObject({ obligacion: null, cobroAlVencer: null, mensajeDelCobro: null, planDeLaTarjeta: null, pagaDoce: null })
    })
  })

  // B4 P6 (c19): con una cortesía de hoy encima no manda ningún contrato nuevo, pero lo que ella pagó sigue debajo: es el plan que TERMINA
  // su cobertura, y se maneja igual que sin la cortesía.
  describe('(B4 P6) con una cortesía de hoy encima de su plan nuevo', () => {
    const SUYO = { fuente: 'HIBRIDO', tipo: 'SUSCRIPCION', contratoId: 'chibrido0000000000000001' }
    beforeEach(() => {
      manda(null)
      prismaMock.venueFeature.findMany.mockResolvedValue([planProFeature({ stripeSubscriptionId: null, endDate: future })])
      mockVence.mockResolvedValue({ fin: FIN, alFin: ganador(SUYO) })
    })

    it('su suscripción al día: Quitar, Cambiar y «Paga 12 meses»; la transferencia, con el texto de siempre', async () => {
      conSuscripcion({ intervalo: 'MONTHLY' })
      const e = await estado()
      expect(e.origin?.kind).toBe('COMP')
      expect(e.botones).toEqual(['TRANSFERENCIA', 'YA_TE_PAGUE', 'HABLAR', 'PAGA_12_MESES', 'QUITAR_TARJETA', 'CAMBIAR_TARJETA'])
      expect(e.pagaDoce).toEqual({ via: 'COMPRA', planId: 'PRO', planName: 'Pro', importeCents: null })
      expect(e.pagoManual?.conTarjetaAutomatica).toBe(CON_TARJETA)
    })

    it.each([
      ['quitó su tarjeta', SUYO, 'Pagado hasta el 4-ene · sin cobro automático. Pon tu tarjeta para que se renueve sola'],
      ['es una prueba, sin nada que cobrarle', {}, null],
    ])('%s: «Guardar tarjeta» para el fin de lo suyo', async (_, suyo, mensajeDelCobro) => {
      mockVence.mockResolvedValue({ fin: FIN, alFin: ganador(suyo) })
      const e = await estado()
      expect(e.botones).toEqual(['GUARDAR_TARJETA', 'TRANSFERENCIA', 'YA_TE_PAGUE', 'HABLAR', 'PAGA_12_MESES'])
      expect(e).toMatchObject({ obligacion: null, mensajeDelCobro, pagaDoce: { via: 'GUARDAR', planId: 'PRO' } })
    })

    it('pagado hasta las 0:00 del 5: «Pagado hasta el 4»', async () => {
      const fin = new Date('2027-01-05T06:00:00.000Z')
      mockVence.mockResolvedValue({ fin, alFin: ganador({ ...SUYO, finDeCobertura: fin }) })
      expect((await estado()).mensajeDelCobro).toMatch(/^Pagado hasta el 4-ene ·/)
    })

    it('sin nada suyo debajo (nunca tuvo, o se le acabó hace más de 3 días): los botones de hoy', async () => {
      mockVence.mockResolvedValue({ fin: null, alFin: null })
      const e = await estado()
      expect(e.botones).toEqual(['PAGAR_CON_TARJETA', 'TRANSFERENCIA', 'YA_TE_PAGUE', 'HABLAR'])
      expect(e).toMatchObject({ obligacion: null, mensajeDelCobro: null, planDeLaTarjeta: null, pagaDoce: null })
    })

    it('con un plan clásico que cobra Stripe encima, sólo «Hablar», como hoy', async () => {
      prismaMock.venueFeature.findMany.mockResolvedValue([planProFeature()])
      mockStripe.retrievePlanSubscription.mockResolvedValue(subSummary())
      conSuscripcion({ intervalo: 'MONTHLY' })
      const e = await estado()
      expect(e.origin?.kind).toBe('CLASSIC')
      expect(e.botones).toEqual(['HABLAR'])
      expect(e.obligacion).toBeNull()
    })
  })

  // Coherencia B1 r1 #4: un plan v2 pagado con tarjeta (contrato híbrido con `planId`, `planTier` null) decía `origin: NONE`, sin precio
  // ni intervalo. Su origen sale del MISMO ganador que pone `planId`/`planName`: el contrato, su precio del último periodo y su intervalo.
  describe('coherencia #4: el origen de un plan v2 pagado con tarjeta', () => {
    const HC = 'chibrido0000000000000044'
    const v2Anual = {
      id: HC,
      venueId: V,
      planId: 'PRO',
      planTier: null,
      stripeSubscriptionId: 'sub_v2',
      revision: 2,
      paidThrough: FIN,
      cancelAt: null,
      endedAt: null,
      publication: { definition: { kind: 'PLAN', planId: 'PRO', terms: { currency: 'MXN', interval: 'YEARLY', price: 11588.4 } } },
      purchase: { lastIssue: null },
    }
    const PRO = ['LOYALTY_PROGRAM']
    beforeEach(() => {
      manda(ganador({ fuente: 'HIBRIDO', tipo: 'SUSCRIPCION', contratoId: HC, featureCodes: PRO, finDelContrato: FIN }))
      // El contrato del ganador, por su id (el de E9 se lee con `select` y no se usa aquí).
      prismaMock.hybridContract.findFirst.mockImplementation((async (a: { where?: { id?: string } }) =>
        a.where?.id === HC ? v2Anual : null) as never)
      prismaMock.hybridPaymentPeriod.findFirst.mockResolvedValue({ composition: [{ contractId: HC, amount: '11588.40' }] } as never)
    })
    afterEach(() => prismaMock.hybridPaymentPeriod.findFirst.mockReset())

    it('con el interruptor prendido: CONTRACT con su contrato, su precio del último periodo, anual y su plan', async () => {
      const e = await getPlanState(V, { degradar: true })
      expect(e.origin).toEqual({
        kind: 'CONTRACT',
        tier: null,
        price: { base: 9990, gross: 11588.4, currency: 'MXN' },
        interval: 'year',
        currentPeriodEnd: FIN.toISOString(),
        cancelAt: null,
        contractId: HC,
        contractRevision: 2,
        subscriptionId: 'sub_v2',
        paymentIssue: null,
        planId: 'PRO',
      })
      expect(e).toMatchObject({ planId: 'PRO', planName: 'Pro', pagadoHasta: FIN.toISOString() })
    })

    it('(B4 P6) con la renovación devuelta (`paidThrough` se quedó adelante): «hasta» es el fin del periodo que da acceso', async () => {
      const adelante = { ...v2Anual, paidThrough: new Date(FIN.getTime() + 365 * DAY_MS) }
      prismaMock.hybridContract.findFirst.mockImplementation((async (a: { where?: { id?: string } }) =>
        a.where?.id === HC ? adelante : null) as never)
      expect((await getPlanState(V, { degradar: true })).origin).toMatchObject({ kind: 'CONTRACT', currentPeriodEnd: FIN.toISOString() })
    })

    it('con el interruptor apagado: el origen de hoy (NONE), byte por byte', async () => {
      mockListos = false
      const e = await getPlanState(V, { degradar: true })
      expect(e.origin).toEqual({
        kind: 'NONE',
        tier: null,
        price: null,
        interval: null,
        currentPeriodEnd: null,
        cancelAt: null,
        contractId: null,
        contractRevision: null,
        subscriptionId: null,
        paymentIssue: null,
      })
    })

    // `lastIssue` guarda cualquier falla del conciliador (un corte de Stripe): sólo una devolución o disputa es un problema de pago.
    it.each([
      ['HYBRID_PAYMENT_REVERSED', 'HYBRID_PAYMENT_REVERSED'],
      ['HYBRID_TRANSFER_REVERSED', 'HYBRID_TRANSFER_REVERSED'],
      ['HYBRID_RECONCILIATION_PENDING', null],
      ['HYBRID_PROVIDER_UNKNOWN', null],
      ['ECONNRESET', null],
      [null, null],
    ])('paymentIssue con lastIssue %s → %s', async (lastIssue, paymentIssue) => {
      prismaMock.hybridContract.findFirst.mockImplementation((async (a: { where?: { id?: string } }) =>
        a.where?.id === HC ? { ...v2Anual, purchase: { lastIssue } } : null) as never)
      expect((await getPlanState(V, { degradar: true })).origin?.paymentIssue).toBe(paymentIssue)
    })

    it('tras una falla del conciliador, el bot dice su renovación normal y no una devolución', async () => {
      prismaMock.hybridContract.findFirst.mockImplementation((async (a: { where?: { id?: string } }) =>
        a.where?.id === HC ? { ...v2Anual, purchase: { lastIssue: 'HYBRID_RECONCILIATION_PENDING' } } : null) as never)
      const scope = { venueName: 'Negocio', timezone: 'America/Mexico_City', now: HOY } as DataScope
      const { text } = renderPlan(scope, await getPlanState(V, { degradar: true }))
      expect(text).toContain('Se renueva el 4-ene-2027.')
      expect(text).not.toMatch(/reembolso|disputa/)
    })

    it('un plan LOCAL que manda no cambia su origen (contratoLocal/planLocal lo dicen)', async () => {
      manda(ganador())
      const e = await getPlanState(V, { degradar: true })
      expect(e.origin?.kind).toBe('NONE')
      expect(e.planLocal?.tipo).toBe('PRUEBA')
    })
  })

  it('ruling #9: una cortesía sobre un prepago: Guardar y «Paga 12 meses» son del plan que TERMINA la cobertura (el prepago)', async () => {
    manda(ganador({ tipo: 'CORTESIA', contratoId: 'clocal00000000000cortesia', planId: 'PREMIUM', planName: 'Premium', rango: 3 }))
    mockVence.mockResolvedValue({ alFin: ganador({ tipo: 'PREPAGO', planId: 'PRO', planName: 'Pro' }) })
    const e = await estado()
    expect(e.botones).toEqual(['GUARDAR_TARJETA', 'TRANSFERENCIA', 'YA_TE_PAGUE', 'HABLAR', 'PAGA_12_MESES'])
    expect(e.planDeLaTarjeta).toEqual({ planId: 'PRO', planName: 'Pro' })
    // Sólo se muestra: el lector degrada (lista fija de lectorDelPlanDegrada).
    expect(mockVence).toHaveBeenCalledWith(V, expect.any(Date), expect.anything(), { degradar: true })
    expect(e.pagoManual?.conTarjetaAutomatica).toBeNull()
  })

  it('con sólo una tarjeta guardada (apunte, R3/R21) la transferencia se ofrece normal', async () => {
    prismaMock.cobroAlVencer.findFirst.mockResolvedValue(apunte())
    expect((await estado()).pagoManual?.conTarjetaAutomatica).toBeNull()
  })

  it('desde Gratis: Pagar con tarjeta la trae de vuelta, y «Sube a…» si probó una función de otro plan', async () => {
    manda(null)
    mockSube.mockResolvedValue({ planId: 'PREMIUM', planName: 'Premium' })
    const e = await estado()
    expect(e.botones).toEqual(['PAGAR_CON_TARJETA', 'TRANSFERENCIA', 'YA_TE_PAGUE', 'HABLAR', 'SUBE_A'])
    expect(e.subeA).toEqual({ planId: 'PREMIUM', planName: 'Premium' })
    expect(e.cobroAlVencer).toBeNull()
  })

  it('sin pedirlo (los demás lectores del estado) no trae nada de esto ni lo lee', async () => {
    prismaMock.cobroAlVencer.findFirst.mockResolvedValue(apunte())
    const e = await getPlanState(V, { degradar: true })
    for (const k of ['cobroAlVencer', 'pagoManual', 'botones', 'subeA', 'mensajeDelCobro']) expect(e).not.toHaveProperty(k)
    expect(prismaMock.cobroAlVencer.findFirst).not.toHaveBeenCalled()
    expect(mockIntentos).not.toHaveBeenCalled()
  })

  it('menor #11: un contrato de campaña v1 (CONTRACT) bajo un plan local: sólo Hablar, como el clásico (su compra chocaría con él)', async () => {
    prismaMock.hybridContract.findFirst.mockImplementation((async (a: { include?: unknown }) =>
      a.include
        ? {
            id: 'chibridov1000000000000001',
            planTier: 'PRO',
            stripeSubscriptionId: 'sub_v1',
            paidThrough: new Date(FIN.getTime() + 30 * DAY_MS),
            cancelAt: null,
            revision: 1,
            publication: { definition: {} },
            purchase: { lastIssue: null },
          }
        : null) as never)
    const e = await estado()
    expect(e.origin?.kind).toBe('CONTRACT')
    expect(e.botones).toEqual(['HABLAR'])
    expect(e.planDeLaTarjeta).toBeNull()
  })

  describe('Important #3: un negocio sin la marca de contratos nuevos', () => {
    beforeEach(() => {
      prismaMock.venue.findUnique.mockResolvedValue({
        id: V,
        stripeCustomerId: null,
        stripePaymentMethodId: null,
        conContratosNuevos: false,
        seatCapExempt: false,
        organization: { seatCapExempt: false },
        timezone: 'America/Mexico_City',
      })
    })

    it('con el interruptor prendido, Gratis compra su primer plan v2: Pagar con tarjeta (sin leer el plan nuevo)', async () => {
      const e = await estado()
      expect(e.botones).toEqual(['PAGAR_CON_TARJETA', 'TRANSFERENCIA', 'YA_TE_PAGUE', 'HABLAR'])
      expect(e.puedeElegirOtroPlan).toBe(true)
      expect(e.cobroAlVencer).toBeNull()
      expect(e.pagoManual).toEqual({ transferenciaDisponible: true, intentos: [], conTarjetaAutomatica: null })
      expect(e.planDeLaTarjeta).toBeNull()
      // D8: sin la marca, ni contratos nuevos ni el lector del plan.
      expect(mockNuevos).not.toHaveBeenCalled()
      expect(mockVence).not.toHaveBeenCalled()
      expect(mockReemplaza).not.toHaveBeenCalled()
      expect(mockPuede).not.toHaveBeenCalled()
    })

    it('con el interruptor prendido, un negocio con suscripción clásica: sólo Hablar', async () => {
      prismaMock.venueFeature.findMany.mockResolvedValue([planProFeature()])
      mockStripe.retrievePlanSubscription.mockResolvedValue(subSummary())
      const e = await estado()
      expect(e.origin?.kind).toBe('CLASSIC')
      expect(e.botones).toEqual(['HABLAR'])
    })

    it('con el interruptor apagado, «Tu plan» es el de hoy: ningún campo nuevo ni lectura', async () => {
      mockListos = false
      const e = await estado()
      for (const k of LOS_DE_TU_PLAN) expect(e).not.toHaveProperty(k)
      expect(e).toEqual(await getPlanState(V, { degradar: true }))
      expect(mockIntentos).not.toHaveBeenCalled()
      expect(prismaMock.cobroAlVencer.findFirst).not.toHaveBeenCalled()
    })
  })

  it('con el interruptor apagado, tampoco un negocio con la marca recibe los campos nuevos (idéntico a hoy)', async () => {
    mockListos = false
    prismaMock.cobroAlVencer.findFirst.mockResolvedValue(apunte())
    const e = await estado()
    for (const k of LOS_DE_TU_PLAN) expect(e).not.toHaveProperty(k)
    expect(e).toEqual(await getPlanState(V, { degradar: true }))
    expect(prismaMock.cobroAlVencer.findFirst).not.toHaveBeenCalled()
  })

  // Ola r3 #6 (coherencia r2 #7): los botones nuevos piden lo mismo que la compra: el interruptor Y una v2 vigente. Con el interruptor
  // prendido y la v1 (o sin versión del editor, el respaldo), «Tu plan» es el de develop: ningún campo nuevo ni lectura (B2-S2: salvo
  // `modoDelPlan: 'CLASICO'`).
  it.each([
    ['la v1 vigente', () => punteroA('cver3', 3, definicionDePrueba())],
    ['sin versión del editor (el respaldo)', () => null],
  ])('(ola r3 #6) con el interruptor prendido y %s, «Tu plan» es el de hoy', async (_caso, puntero) => {
    ;(prismaMock.planOfferPointer.findUnique as jest.Mock).mockResolvedValue(puntero())
    prismaMock.cobroAlVencer.findFirst.mockResolvedValue(apunte())
    const e = await estado()
    for (const k of LOS_DE_TU_PLAN) expect(e).not.toHaveProperty(k)
    // B2-S2: sólo dice que es el clásico; lo demás, igual a develop.
    expect(e).toEqual({ ...(await getPlanState(V, { degradar: true })), modoDelPlan: 'CLASICO' })
    expect(prismaMock.cobroAlVencer.findFirst).not.toHaveBeenCalled()
    expect(mockIntentos).not.toHaveBeenCalled()
  })

  // Ola r6 (F): el bot (`plan_status`) dice lo nuevo con la MISMA puerta que los botones: el interruptor y una v2 vigente.
  it('(ola r6, F) planesLibresPrendidos: el interruptor Y una v2 vigente; apagado, ni lee la oferta', async () => {
    ;(prismaMock.planOfferPointer.findUnique as jest.Mock).mockResolvedValue(punteroA('cver4', 4, definicionV2DePrueba()))
    expect(await planesLibresPrendidos()).toBe(true)
    ;(prismaMock.planOfferPointer.findUnique as jest.Mock).mockResolvedValue(punteroA('cver3', 3, definicionDePrueba()))
    expect(await planesLibresPrendidos()).toBe(false)
    ;(prismaMock.planOfferPointer.findUnique as jest.Mock).mockResolvedValue(null)
    expect(await planesLibresPrendidos()).toBe(false)
    mockListos = false
    ;(prismaMock.planOfferPointer.findUnique as jest.Mock).mockClear()
    expect(await planesLibresPrendidos()).toBe(false)
    expect(prismaMock.planOfferPointer.findUnique).not.toHaveBeenCalled()
  })

  it('B2-S2 (Codex d3 plan r2 H5): modoDelPlan dice si «Tu plan» es el nuevo, el clásico o no se pudo leer; apagado, no sale', async () => {
    ;(prismaMock.planOfferPointer.findUnique as jest.Mock).mockResolvedValue(punteroA('cver4', 4, definicionV2DePrueba()))
    expect((await estado()).modoDelPlan).toBe('LIBRES')
    ;(prismaMock.planOfferPointer.findUnique as jest.Mock).mockResolvedValue(punteroA('cver3', 3, definicionDePrueba()))
    const clasico = await estado()
    expect(clasico.modoDelPlan).toBe('CLASICO')
    expect(clasico).not.toHaveProperty('botones')
    ;(prismaMock.planOfferPointer.findUnique as jest.Mock).mockResolvedValue(null)
    expect((await estado()).modoDelPlan).toBe('CLASICO')
    // Antes, una lectura que truena se confundía con la v1 (`vigenteV2ParaMostrar` devolvía null).
    ;(prismaMock.planOfferPointer.findUnique as jest.Mock).mockRejectedValue(new Error('la base no contesta'))
    const desconocido = await estado()
    expect(desconocido.modoDelPlan).toBe('DESCONOCIDO')
    expect(desconocido).not.toHaveProperty('botones')
    // Sólo quien pinta «Tu plan» lo pide.
    expect(await getPlanState(V, { degradar: true })).not.toHaveProperty('modoDelPlan')
    mockListos = false
    expect(await estado()).not.toHaveProperty('modoDelPlan')
  })

  it('🔴 una suscripción clásica no pasa por aquí (§3.3): nunca «Pagar con tarjeta», sólo Hablar', async () => {
    manda(null)
    prismaMock.venueFeature.findMany.mockResolvedValue([planProFeature()])
    mockStripe.retrievePlanSubscription.mockResolvedValue(subSummary())
    const e = await estado()
    expect(e.origin?.kind).toBe('CLASSIC')
    expect(e.botones).toEqual(['HABLAR'])
    expect(e.puedeElegirOtroPlan).toBe(false)
    expect(e.cobroAlVencer).toBeNull()
  })

  // Ensayo de la prueba final (H4): «Elegir» sólo abría la compra con «Pagar con tarjeta» o «Sube a…»; los demás acababan en WhatsApp.
  describe('(H4) puedeElegirOtroPlan: «Elegir» otro plan abre la compra, y «Sube a…» dice lo mismo', () => {
    // Aunque haya probado una función de otro plan.
    const PREMIUM = { planId: 'PREMIUM', planName: 'Premium' }
    beforeEach(() => mockSube.mockResolvedValue(PREMIUM))

    it('lo que diga la regla de la compra, con la suscripción que reemplazaría; «Sube a…» pregunta con la misma', async () => {
      conSuscripcion()
      mockReemplaza.mockResolvedValue('sub_v2')
      for (const deja of [true, false]) {
        mockPuede.mockResolvedValue(deja)
        expect(await estado()).toMatchObject({ puedeElegirOtroPlan: deja, subeA: deja ? PREMIUM : null })
      }
      expect(mockPuede).toHaveBeenLastCalledWith(V, HOY, 'sub_v2')
      expect(mockSube).toHaveBeenLastCalledWith(V, HOY, 'sub_v2')
    })

    it.each<[string, () => unknown]>([
      ['se está cobrando su suscripción', () => conSuscripcion({ estado: 'COBRANDO' })],
      ['se está cobrando su tarjeta guardada', () => conApunte(apunte({ estado: 'COBRANDO' }))],
      [
        'su renovación rechazada sigue viva (la compra pediría pagar antes esa factura)',
        () => (conSuscripcion({ estado: 'FALLO' }), mockViva.mockResolvedValue(true)),
      ],
      ['… y Stripe no contesta si sigue viva', () => (conSuscripcion({ estado: 'FALLO' }), mockViva.mockRejectedValue(new Error('tarde')))],
      [
        'se le devolvió su cobro y le toca otro: de su tarjeta, sólo quitarla',
        () => (manda(null), mockVence.mockResolvedValue({ fin: null, alFin: null }), conSuscripcion({ intervalo: 'MONTHLY' })),
      ],
      [
        'otra suscripción suya, vencida, sigue viva en Stripe',
        () => (mockVence.mockResolvedValue({ fin: FIN, alFin: null, porCortar: 'sub_vieja' }), mockViva.mockResolvedValue(true)),
      ],
    ])('no, aunque la regla la deje pasar: %s', async (_, sembrar) => {
      sembrar()
      const e = await estado()
      expect(e).toMatchObject({ puedeElegirOtroPlan: false, subeA: null })
      expect(e.botones).not.toContain('SUBE_A')
    })

    it('la cobranza de Stripe ya canceló su renovación rechazada: lo que diga la regla', async () => {
      conSuscripcion({ estado: 'FALLO' })
      mockViva.mockResolvedValue(false)
      expect((await estado()).puedeElegirOtroPlan).toBe(true)
    })

    it('si no se puede leer: no, con su aviso, y lo demás de «Tu plan» igual', async () => {
      const normal = await estado()
      ;(logger.warn as jest.Mock).mockClear()
      mockPuede.mockRejectedValue(new Error('la base no contesta'))
      const botones = normal.botones!.filter(b => b !== 'SUBE_A')
      expect(await estado()).toEqual({ ...normal, puedeElegirOtroPlan: false, subeA: null, botones })
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Tu plan:'), expect.objectContaining({ venueId: V }))
    })
  })
})
