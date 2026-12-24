/**
 * Unit tests for applyRetentionOffer (cancellation-retention flow).
 *
 * Strategy: the global setup (tests/__helpers__/setup.ts) mocks prismaClient + logger.
 * We additionally mock the stripe.service module so we can drive the Stripe-side helpers
 * (retrievePlanSubscription / applySubscriptionCoupon) and the
 * access/basePlan.service (getVenueBaseTier), then assert the service:
 *   - applies RETENTION_30_3M on the 'discount' offer when eligible (tenure ≥30d, no discount),
 *   - never pauses collection: the pause gave the full plan for free (founder, 21-dic),
 *   - blocks (BadRequestError) when the subscription already carries a discount (non-stackable),
 *   - blocks (BadRequestError) when subscription tenure < 30 days (anti-farm),
 *   - blocks (BadRequestError) when the venue has no active base plan,
 *   - blocks (BadRequestError) when there is no Stripe subscription.
 */

// --- Mocks ---------------------------------------------------------------

const mockGetVenueBaseTier = jest.fn()
// basePlan.service exports both the access helpers AND the constants/derivePlanState that
// planState.service imports — preserve the real module and only override getVenueBaseTier.
jest.mock('@/services/access/basePlan.service', () => {
  const actual = jest.requireActual('@/services/access/basePlan.service')
  return { __esModule: true, ...actual, getVenueBaseTier: (...args: any[]) => mockGetVenueBaseTier(...args) }
})

const mockReintentarLaDeudaSola = jest.fn()
const mockAsegurarElCorte = jest.fn()
const mockApplySubscriptionCoupon = jest.fn()
const mockRetrievePlanSubscription = jest.fn()
const mockSetSubscriptionCancelAtPeriodEnd = jest.fn()
jest.mock('@/services/stripe.service', () => ({
  __esModule: true,
  applySubscriptionCoupon: (...a: any[]) => mockApplySubscriptionCoupon(...a),
  retrievePlanSubscription: (...a: any[]) => mockRetrievePlanSubscription(...a),
  setSubscriptionCancelAtPeriodEnd: (...a: any[]) => mockSetSubscriptionCancelAtPeriodEnd(...a),
  reintentarLaDeudaSola: (...a: any[]) => mockReintentarLaDeudaSola(...a),
  asegurarElCorteDeLaDeuda: (...a: any[]) => mockAsegurarElCorte(...a),
}))

// Email + notification: applyRetentionOffer doesn't email, but planState.service imports them
// at module load, so provide light stubs to keep the module graph happy.
jest.mock('@/services/email.service', () => ({ __esModule: true, default: { sendPlanCancellationEmail: jest.fn() } }))
jest.mock('@/services/access/planNotification.service', () => ({
  __esModule: true,
  resolvePlanNotificationTarget: jest.fn(),
}))

import { prismaMock } from '../../__helpers__/setup'
import { applyRetentionOffer, cancelPlan, reactivatePlan, RETENTION_DISCOUNT_COUPON } from '@/services/dashboard/planState.service'
import { BadRequestError } from '@/errors/AppError'
import { validateRequest } from '@/middlewares/validation'
import { applyRetentionOfferSchema } from '@/schemas/dashboard/venue.schema'
import emailService from '@/services/email.service'
import { resolvePlanNotificationTarget } from '@/services/access/planNotification.service'

const VENUE_ID = 'venue_1'
const SUB_ID = 'sub_123'

const DAY_MS = 86400000
/** Created 60 days ago → well past the 30-day tenure threshold (eligible). */
const TENURED_CREATED_AT = new Date(Date.now() - 60 * DAY_MS)
/** Created 5 days ago → inside the first billing cycle (NOT eligible for discount). */
const FRESH_CREATED_AT = new Date(Date.now() - 5 * DAY_MS)

// A PLAN_PRO VenueFeature row as returned by findPlanProFeature's select.
const planProFeature = {
  id: 'vf_1',
  active: true,
  endDate: null,
  suspendedAt: null,
  gracePeriodEndsAt: null,
  monthlyPrice: { toNumber: () => 999 },
  stripeSubscriptionId: SUB_ID,
  feature: { code: 'PLAN_PRO', name: 'Plan Avoqado Pro' },
}

/** Build a retrievePlanSubscription summary with sensible defaults. */
function subSummary(overrides: Record<string, unknown> = {}) {
  return {
    status: 'active',
    cancelAtPeriodEnd: false,
    currentPeriodEnd: new Date('2026-07-01T00:00:00Z'),
    createdAt: TENURED_CREATED_AT,
    hasActiveDiscount: false,
    interval: 'month',
    grossAmountCents: 115884,
    ...overrides,
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  // Active base plan by default.
  mockGetVenueBaseTier.mockResolvedValue('PRO')
  mockApplySubscriptionCoupon.mockResolvedValue({ id: SUB_ID })
  // Eligible by default: tenured (60d) + no active discount.
  mockRetrievePlanSubscription.mockResolvedValue(subSummary())
  // getPlanState (called at the end) reads the VenueFeature + venue + Stripe sub.
  prismaMock.venue.findUnique.mockResolvedValue({ id: VENUE_ID, stripeCustomerId: 'cus_1' })
  prismaMock.venueFeature.findMany.mockResolvedValue([planProFeature])
})

describe('applyRetentionOffer', () => {
  it('discount offer: applies RETENTION_30_3M when eligible (tenure ≥30d, no discount)', async () => {
    const state = await applyRetentionOffer(VENUE_ID)

    expect(mockRetrievePlanSubscription).toHaveBeenCalledWith(SUB_ID)
    expect(mockApplySubscriptionCoupon).toHaveBeenCalledWith(SUB_ID, RETENTION_DISCOUNT_COUPON)
    // Returns the refreshed PlanState envelope.
    expect(state.hasPlan).toBe(true)
  })

  it('anti-abuse: blocks with BadRequestError when the subscription already has a discount', async () => {
    mockRetrievePlanSubscription.mockResolvedValue(subSummary({ hasActiveDiscount: true }))

    await expect(applyRetentionOffer(VENUE_ID)).rejects.toBeInstanceOf(BadRequestError)
    await expect(applyRetentionOffer(VENUE_ID)).rejects.toThrow('Ya tienes una oferta activa.')
    expect(mockApplySubscriptionCoupon).not.toHaveBeenCalled()
  })

  it('anti-farm: blocks the discount offer with BadRequestError when tenure < 30 days', async () => {
    mockRetrievePlanSubscription.mockResolvedValue(subSummary({ createdAt: FRESH_CREATED_AT }))

    await expect(applyRetentionOffer(VENUE_ID)).rejects.toBeInstanceOf(BadRequestError)
    await expect(applyRetentionOffer(VENUE_ID)).rejects.toThrow('después de tu primer mes')
    expect(mockApplySubscriptionCoupon).not.toHaveBeenCalled()
  })

  // hz:126035cb:D17: la renovación cae dentro de los 3 meses del cupón (30 % del año entero) o después (no recibe nada).
  it.each([
    ['anual', 'year'],
    ['sin intervalo conocido', null],
  ])('no la aplica a un plan %s', async (_caso, interval) => {
    mockRetrievePlanSubscription.mockResolvedValue(subSummary({ interval }))

    await expect(applyRetentionOffer(VENUE_ID)).rejects.toBeInstanceOf(BadRequestError)
    await expect(applyRetentionOffer(VENUE_ID)).rejects.toThrow('Esta oferta es para planes que se pagan cada mes.')
    expect(mockApplySubscriptionCoupon).not.toHaveBeenCalled()
  })

  it('blocks with BadRequestError when the venue has no active base plan', async () => {
    mockGetVenueBaseTier.mockResolvedValue(null)

    await expect(applyRetentionOffer(VENUE_ID)).rejects.toBeInstanceOf(BadRequestError)
    // Never reaches the Stripe eligibility read / apply.
    expect(mockRetrievePlanSubscription).not.toHaveBeenCalled()
    expect(mockApplySubscriptionCoupon).not.toHaveBeenCalled()
  })

  it('blocks when there is an active plan but no Stripe subscription id', async () => {
    prismaMock.venueFeature.findMany.mockResolvedValue([{ ...planProFeature, stripeSubscriptionId: null }])

    await expect(applyRetentionOffer(VENUE_ID)).rejects.toBeInstanceOf(BadRequestError)
    expect(mockApplySubscriptionCoupon).not.toHaveBeenCalled()
  })
})

/**
 * Founder, 21-dic: «si no pagan el mes no se puede» usar el plan. La oferta de pausar dejaba el plan completo dos meses sin cobrar (con plan
 * anual, el año entero): se quitó (docs/audit/2026-12-21-pausar-el-plan/). Una pestaña vieja todavía la pide por este endpoint.
 */
describe('🔴 la pausa que regalaba el plan ya no existe', () => {
  const pide = async (body: unknown) => {
    const req: any = { params: { venueId: VENUE_ID }, body }
    const next = jest.fn()
    await validateRequest(applyRetentionOfferSchema)(req, {} as any, next)
    return { req, error: next.mock.calls[0][0] }
  }

  it("una pestaña vieja que pide { offer: 'pause' } recibe un 400 que lo explica, y no el descuento", async () => {
    const { error } = await pide({ offer: 'pause' })
    expect(error).toBeInstanceOf(BadRequestError)
    expect(error.message).toBe('Pausar el plan ya no está disponible. Recarga la página para ver tus opciones.')
    expect(error.code).toBe('PAUSE_OFFER_RETIRED')
    expect(mockApplySubscriptionCoupon).not.toHaveBeenCalled()
  })

  it.each([[{}], [{ offer: 'discount' }]])('el descuento sigue igual: %j', async body => {
    const { req, error } = await pide(body)
    expect(error).toBeUndefined()
    expect(req.body.offer).toBe('discount')
  })
})

// Codex cobranza r1 #9: Stripe reintenta el día 8 y le cobraba a quien ya había cancelado; y el correo prometía el periodo sin pagar.
describe('cancelar debiendo un cobro', () => {
  const MANANA = new Date(Date.now() + DAY_MS)
  beforeEach(() => {
    ;(resolvePlanNotificationTarget as jest.Mock).mockResolvedValue({
      email: 'owner@x.com',
      locale: 'es',
      venueName: 'Bar',
      ownerName: 'Ana',
    })
    mockSetSubscriptionCancelAtPeriodEnd.mockResolvedValue({ id: SUB_ID })
    mockReintentarLaDeudaSola.mockReset().mockResolvedValue(undefined)
    mockAsegurarElCorte.mockReset().mockResolvedValue(MANANA)
    ;(emailService.sendPlanCancellationEmail as jest.Mock).mockClear()
    mockRetrievePlanSubscription.mockResolvedValue(subSummary({ status: 'past_due' }))
    prismaMock.venueFeature.findMany.mockResolvedValue([{ ...planProFeature, endDate: MANANA, gracePeriodEndsAt: MANANA }])
  })

  it('🔴 Stripe deja de intentar lo pendiente ANTES de programar la baja, y el correo dice el fin de su gracia', async () => {
    await cancelPlan(VENUE_ID)
    expect(mockReintentarLaDeudaSola).toHaveBeenCalledWith(SUB_ID, false)
    expect(mockReintentarLaDeudaSola.mock.invocationCallOrder[0]).toBeLessThan(
      mockSetSubscriptionCancelAtPeriodEnd.mock.invocationCallOrder[0],
    )
    expect((emailService.sendPlanCancellationEmail as jest.Mock).mock.calls[0][1]).toMatchObject({ accessUntil: MANANA, owes: true })
  })

  it('🔴 Codex cobranza r2 #1: sin vencimiento, primero se lo pone; con la gracia ya vencida no sale «Conservarás el acceso»', async () => {
    prismaMock.venueFeature.findMany.mockResolvedValue([{ ...planProFeature, endDate: null, gracePeriodEndsAt: null }])
    await cancelPlan(VENUE_ID)
    expect(mockAsegurarElCorte).toHaveBeenCalledWith(planProFeature.id)
    expect(mockAsegurarElCorte.mock.invocationCallOrder[0]).toBeLessThan(mockReintentarLaDeudaSola.mock.invocationCallOrder[0])
    expect((emailService.sendPlanCancellationEmail as jest.Mock).mock.calls[0][1].accessUntil).toEqual(MANANA)
    ;(emailService.sendPlanCancellationEmail as jest.Mock).mockClear()
    mockAsegurarElCorte.mockResolvedValue(new Date(Date.now() - DAY_MS))
    await cancelPlan(VENUE_ID)
    expect(emailService.sendPlanCancellationEmail).not.toHaveBeenCalled()
  })

  it('🔴 Codex cobranza r3 #2: Stripe no contesta si debe → no se cancela a medias ni sale el correo; se repite', async () => {
    mockRetrievePlanSubscription.mockRejectedValue(new Error('Stripe 503'))
    await expect(cancelPlan(VENUE_ID)).rejects.toThrow('Stripe 503')
    expect(mockSetSubscriptionCancelAtPeriodEnd).not.toHaveBeenCalled()
    expect(emailService.sendPlanCancellationEmail).not.toHaveBeenCalled()
  })

  it('si Stripe no contesta eso, no se programa nada: se puede repetir', async () => {
    mockReintentarLaDeudaSola.mockRejectedValue(new Error('Stripe 503'))
    await expect(cancelPlan(VENUE_ID)).rejects.toThrow('Stripe 503')
    expect(mockSetSubscriptionCancelAtPeriodEnd).not.toHaveBeenCalled()
  })

  it('se arrepiente (Reanudar) → Stripe vuelve a intentarlo', async () => {
    await reactivatePlan(VENUE_ID)
    expect(mockReintentarLaDeudaSola).toHaveBeenCalledWith(SUB_ID, true)
  })

  it('REGRESIÓN: al corriente no se toca ninguna factura', async () => {
    mockRetrievePlanSubscription.mockResolvedValue(subSummary())
    await cancelPlan(VENUE_ID)
    expect(mockReintentarLaDeudaSola).not.toHaveBeenCalled()
  })
})

// Founder, 21-dic: «que no puedan bypass el pago». Con un cobro fallido, en la gracia todavía hay acceso y se podía pedir la oferta.
describe('con un cobro fallido no hay oferta para quedarse', () => {
  it('🔴 con la suscripción past_due → la rechaza y no toca Stripe', async () => {
    mockRetrievePlanSubscription.mockResolvedValue(subSummary({ status: 'past_due' }))
    await expect(applyRetentionOffer(VENUE_ID)).rejects.toThrow('Tienes un pago pendiente')
    expect(mockApplySubscriptionCoupon).not.toHaveBeenCalled()
  })
})

// 🔴 Real defect (2026-09-27): when Stripe's period end was unknown, the cancellation email used the WIN-BACK
// deadline as "you keep access until…" — a made-up date. Unknown stays unknown: the email gets null.
describe('cancelPlan — the cancellation email never invents the access date', () => {
  beforeEach(() => {
    ;(resolvePlanNotificationTarget as jest.Mock).mockResolvedValue({
      email: 'owner@x.com',
      locale: 'es',
      venueName: 'Bar',
      ownerName: 'Ana',
    })
    mockSetSubscriptionCancelAtPeriodEnd.mockResolvedValue({ id: SUB_ID })
  })

  it('🔴 unknown period end → accessUntil null, never the win-back deadline', async () => {
    mockRetrievePlanSubscription.mockResolvedValue(subSummary({ currentPeriodEnd: null }))

    await cancelPlan(VENUE_ID)

    expect((emailService.sendPlanCancellationEmail as jest.Mock).mock.calls[0][1].accessUntil).toBeNull()
  })

  const AYER = new Date(Date.now() - DAY_MS)
  it.each([
    ['suspendido por falta de pago', { active: false, suspendedAt: AYER }],
    ['vencida la gracia de su prueba, todavía sin suspender', { endDate: AYER, gracePeriodEndsAt: AYER }],
  ])('🔴 %s → no se le dice «Conservarás el acceso completo»: sin correo', async (_caso, fila) => {
    prismaMock.venueFeature.findMany.mockResolvedValue([{ ...planProFeature, ...fila }])
    await cancelPlan(VENUE_ID)
    expect(mockSetSubscriptionCancelAtPeriodEnd).toHaveBeenCalled()
    expect(emailService.sendPlanCancellationEmail).not.toHaveBeenCalled()
  })

  it('known period end → that exact date', async () => {
    await cancelPlan(VENUE_ID)

    expect((emailService.sendPlanCancellationEmail as jest.Mock).mock.calls[0][1].accessUntil).toEqual(new Date('2026-07-01T00:00:00Z'))
  })
})

/**
 * D42 (12-nov-2026): al aceptar la oferta de retención la bitácora guardaba PLAN_RETENTION_DISCOUNT SIN quién del negocio la aceptó (`staffId` vacío). Su vecino PLAN_CANCEL_SCHEDULED sí lo guarda.
 * Mismo hueco que el D30 (#407, superadmin) y el D36 (#416, funciones del dueño).
 */
describe('D42 · bitácora: quién aceptó la oferta de retención', () => {
  const { logAction } = jest.requireMock('@/services/dashboard/activity-log.service')
  const asiento = (action: string) => {
    const llamadas = (logAction as jest.Mock).mock.calls.map((c: any[]) => c[0]).filter((p: any) => p.action === action)
    expect(llamadas).toHaveLength(1)
    return llamadas[0]
  }
  beforeEach(() => (logAction as jest.Mock).mockClear())

  it('descuento: guarda quién, la fila del plan y el cupón', async () => {
    await applyRetentionOffer(VENUE_ID, 'staff-1')

    expect(asiento('PLAN_RETENTION_DISCOUNT')).toEqual({
      staffId: 'staff-1',
      venueId: VENUE_ID,
      action: 'PLAN_RETENTION_DISCOUNT',
      entity: 'VenueFeature',
      entityId: planProFeature.id,
      data: { subscriptionId: SUB_ID, coupon: RETENTION_DISCOUNT_COUPON },
    })
  })

  it('sin actor (llamador viejo): no truena y guarda staffId null', async () => {
    await expect(applyRetentionOffer(VENUE_ID)).resolves.toBeDefined()
    expect(asiento('PLAN_RETENTION_DISCOUNT').staffId).toBeNull()
  })

  it('controlador: POST …/plan/retention-offer manda el usuario de la sesión al servicio', async () => {
    const svc = jest.requireActual('@/services/dashboard/planState.service')
    const spy = jest.spyOn(svc, 'applyRetentionOffer').mockResolvedValue({ hasPlan: true } as never)
    const { applyVenueRetentionOffer } = jest.requireActual('@/controllers/dashboard/venue.dashboard.controller')
    const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn() }
    const next = jest.fn()

    await applyVenueRetentionOffer(
      { params: { venueId: VENUE_ID }, body: { offer: 'discount' }, authContext: { userId: 'staff-1' } } as any,
      res,
      next,
    )

    expect(next).not.toHaveBeenCalled()
    expect(spy).toHaveBeenCalledWith(VENUE_ID, 'staff-1')
    expect(res.status).toHaveBeenCalledWith(200)
    spy.mockRestore()
  })
})
