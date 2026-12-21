/**
 * Unit tests for applyRetentionOffer (cancellation-retention flow).
 *
 * Strategy: the global setup (tests/__helpers__/setup.ts) mocks prismaClient + logger.
 * We additionally mock the stripe.service module so we can drive the Stripe-side helpers
 * (retrievePlanSubscription / applySubscriptionCoupon / pauseSubscriptionCollection) and the
 * access/basePlan.service (getVenueBaseTier), then assert the service:
 *   - applies RETENTION_30_3M on the 'discount' offer when eligible (tenure ≥30d, no discount),
 *   - pauses collection on the 'pause' offer,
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
const mockPauseSubscriptionCollection = jest.fn()
const mockRetrievePlanSubscription = jest.fn()
const mockSetSubscriptionCancelAtPeriodEnd = jest.fn()
jest.mock('@/services/stripe.service', () => ({
  __esModule: true,
  applySubscriptionCoupon: (...a: any[]) => mockApplySubscriptionCoupon(...a),
  pauseSubscriptionCollection: (...a: any[]) => mockPauseSubscriptionCollection(...a),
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
import emailService from '@/services/email.service'
import { resolvePlanNotificationTarget } from '@/services/access/planNotification.service'

let pausaPrevia: { createdAt: Date } | null = null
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
    /** 🔴 Codex N3: hasta ahora el servidor NO leía si ya había una pausa, y por eso se podía extender sin fin. */
    pausedUntil: null as Date | null,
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
  mockPauseSubscriptionCollection.mockResolvedValue({ id: SUB_ID })
  // Eligible by default: tenured (60d) + no active discount.
  mockRetrievePlanSubscription.mockResolvedValue(subSummary())
  // getPlanState (called at the end) reads the VenueFeature + venue + Stripe sub.
  prismaMock.venue.findUnique.mockResolvedValue({ id: VENUE_ID, stripeCustomerId: 'cus_1' })
  prismaMock.venueFeature.findMany.mockResolvedValue([planProFeature])
  // 🔴 Codex N3: el tope de frecuencia se lee de la bitácora (sin pausas previas por defecto).
  // El mock HONRA el `where.createdAt.gte`: si no, una pausa vieja se devolvería como si estuviera dentro de la
  // ventana y la prueba pasaría por el motivo equivocado.
  pausaPrevia = null
  prismaMock.activityLog.findFirst.mockImplementation(async (args: any) => {
    if (!pausaPrevia) return null
    const desde: Date | undefined = args?.where?.createdAt?.gte
    return !desde || pausaPrevia.createdAt >= desde ? pausaPrevia : null
  })
})

describe('applyRetentionOffer', () => {
  it('discount offer: applies RETENTION_30_3M when eligible (tenure ≥30d, no discount)', async () => {
    const state = await applyRetentionOffer(VENUE_ID, 'discount')

    expect(mockRetrievePlanSubscription).toHaveBeenCalledWith(SUB_ID)
    expect(mockApplySubscriptionCoupon).toHaveBeenCalledWith(SUB_ID, RETENTION_DISCOUNT_COUPON)
    expect(mockPauseSubscriptionCollection).not.toHaveBeenCalled()
    // Returns the refreshed PlanState envelope.
    expect(state.hasPlan).toBe(true)
  })

  it('defaults to the discount offer when no offer is passed', async () => {
    await applyRetentionOffer(VENUE_ID)
    expect(mockApplySubscriptionCoupon).toHaveBeenCalledWith(SUB_ID, RETENTION_DISCOUNT_COUPON)
  })

  it('pause offer: pauses collection (~2 months) instead of applying a coupon', async () => {
    await applyRetentionOffer(VENUE_ID, 'pause')

    expect(mockPauseSubscriptionCollection).toHaveBeenCalledTimes(1)
    const [subArg, resumesAt] = mockPauseSubscriptionCollection.mock.calls[0]
    expect(subArg).toBe(SUB_ID)
    expect(resumesAt).toBeInstanceOf(Date)
    expect(resumesAt.getTime()).toBeGreaterThan(Date.now())
    expect(mockApplySubscriptionCoupon).not.toHaveBeenCalled()
  })

  it('pause offer: allowed even when tenure < 30 days (pause grants no discount to farm)', async () => {
    mockRetrievePlanSubscription.mockResolvedValue(subSummary({ createdAt: FRESH_CREATED_AT }))

    await applyRetentionOffer(VENUE_ID, 'pause')
    expect(mockPauseSubscriptionCollection).toHaveBeenCalledTimes(1)
  })

  it('anti-abuse: blocks with BadRequestError when the subscription already has a discount', async () => {
    mockRetrievePlanSubscription.mockResolvedValue(subSummary({ hasActiveDiscount: true }))

    await expect(applyRetentionOffer(VENUE_ID, 'discount')).rejects.toBeInstanceOf(BadRequestError)
    await expect(applyRetentionOffer(VENUE_ID, 'discount')).rejects.toThrow('Ya tienes una oferta activa.')
    expect(mockApplySubscriptionCoupon).not.toHaveBeenCalled()
    expect(mockPauseSubscriptionCollection).not.toHaveBeenCalled()
  })

  it('anti-farm: blocks the discount offer with BadRequestError when tenure < 30 days', async () => {
    mockRetrievePlanSubscription.mockResolvedValue(subSummary({ createdAt: FRESH_CREATED_AT }))

    await expect(applyRetentionOffer(VENUE_ID, 'discount')).rejects.toBeInstanceOf(BadRequestError)
    await expect(applyRetentionOffer(VENUE_ID, 'discount')).rejects.toThrow('después de tu primer mes')
    expect(mockApplySubscriptionCoupon).not.toHaveBeenCalled()
  })

  it('blocks with BadRequestError when the venue has no active base plan', async () => {
    mockGetVenueBaseTier.mockResolvedValue(null)

    await expect(applyRetentionOffer(VENUE_ID, 'discount')).rejects.toBeInstanceOf(BadRequestError)
    // Never reaches the Stripe eligibility read / apply.
    expect(mockRetrievePlanSubscription).not.toHaveBeenCalled()
    expect(mockApplySubscriptionCoupon).not.toHaveBeenCalled()
  })

  it('blocks when there is an active plan but no Stripe subscription id', async () => {
    prismaMock.venueFeature.findMany.mockResolvedValue([{ ...planProFeature, stripeSubscriptionId: null }])

    await expect(applyRetentionOffer(VENUE_ID, 'discount')).rejects.toBeInstanceOf(BadRequestError)
    expect(mockApplySubscriptionCoupon).not.toHaveBeenCalled()
  })
})

/**
 * 🔴 Codex N3 (ronda 4, P1) — y está DESPLEGADO: la oferta de PAUSA dejaba conservar el plan sin pagar de forma
 * indefinida. El único antiabuso era «¿ya tienes un descuento activo?», y una pausa NO es un descuento; nada
 * persistía que ya se hubiera usado (sólo un `ActivityLog` que ningún candado leía); la fecha de reanudación se
 * recalculaba a «hoy + 2 meses» en CADA llamada, así que pedirla otra vez antes de que venciera la extendía; y la
 * fila de `VenueFeature` no se toca, así que el acceso se conserva entero. Con `mark_uncollectible`, esos periodos
 * no se cobran después.
 *
 * 🔑 No se cierra la oferta: existe para no perder a un cliente con problemas de flujo, que es justo nuestro ICP.
 * Lo que le faltaba era TOPE. Y el tope va en el servidor a propósito: este endpoint ya devuelve mensajes que la
 * pantalla muestra, así que no hace falta tocar el dashboard para que el cliente entienda qué pasó.
 */
describe('🔴 N3: la pausa tiene tope', () => {
  it('🔴 no se puede extender una pausa que ya está corriendo', async () => {
    mockRetrievePlanSubscription.mockResolvedValue(subSummary({ pausedUntil: new Date('2026-12-01T00:00:00Z') }))

    await expect(applyRetentionOffer(VENUE_ID, 'pause')).rejects.toThrow(BadRequestError)
    expect(mockPauseSubscriptionCollection).not.toHaveBeenCalled()
  })

  it('🔴 y no se puede pedir otra antes de que pase el periodo mínimo entre pausas', async () => {
    pausaPrevia = { createdAt: new Date(Date.now() - 30 * 24 * 3600_000) }

    await expect(applyRetentionOffer(VENUE_ID, 'pause')).rejects.toThrow(BadRequestError)
    expect(mockPauseSubscriptionCollection).not.toHaveBeenCalled()
  })

  it('una pausa vieja (fuera del periodo mínimo) sí permite otra', async () => {
    pausaPrevia = { createdAt: new Date(Date.now() - 400 * 24 * 3600_000) }

    await applyRetentionOffer(VENUE_ID, 'pause')

    expect(mockPauseSubscriptionCollection).toHaveBeenCalled()
  })

  it('el tope NO estorba a la oferta de descuento (son ofertas distintas)', async () => {
    pausaPrevia = { createdAt: new Date(Date.now() - 30 * 24 * 3600_000) }

    await applyRetentionOffer(VENUE_ID, 'discount')

    expect(mockApplySubscriptionCoupon).toHaveBeenCalled()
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

// Founder, 21-dic: «que no puedan bypass el pago». Con un cobro fallido, en la gracia todavía hay acceso y se podía pedir la pausa.
describe('con un cobro fallido no hay oferta para quedarse', () => {
  it.each(['discount', 'pause'] as const)('🔴 «%s» con la suscripción past_due → la rechaza y no toca Stripe', async oferta => {
    mockRetrievePlanSubscription.mockResolvedValue(subSummary({ status: 'past_due' }))
    await expect(applyRetentionOffer(VENUE_ID, oferta)).rejects.toThrow('Tienes un pago pendiente')
    expect(mockApplySubscriptionCoupon).not.toHaveBeenCalled()
    expect(mockPauseSubscriptionCollection).not.toHaveBeenCalled()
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
 * D42 (12-nov-2026): al aceptar la oferta de retención (descuento o pausa) la bitácora guardaba PLAN_RETENTION_DISCOUNT /
 * PLAN_RETENTION_PAUSE SIN quién del negocio la aceptó (`staffId` vacío). Su vecino PLAN_CANCEL_SCHEDULED sí lo guarda.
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
    await applyRetentionOffer(VENUE_ID, 'discount', 'staff-1')

    expect(asiento('PLAN_RETENTION_DISCOUNT')).toEqual({
      staffId: 'staff-1',
      venueId: VENUE_ID,
      action: 'PLAN_RETENTION_DISCOUNT',
      entity: 'VenueFeature',
      entityId: planProFeature.id,
      data: { subscriptionId: SUB_ID, coupon: RETENTION_DISCOUNT_COUPON },
    })
  })

  it('pausa: guarda quién y hasta cuándo', async () => {
    await applyRetentionOffer(VENUE_ID, 'pause', 'staff-1')

    expect(asiento('PLAN_RETENTION_PAUSE')).toMatchObject({
      staffId: 'staff-1',
      venueId: VENUE_ID,
      entity: 'VenueFeature',
      entityId: planProFeature.id,
      data: { subscriptionId: SUB_ID, resumesAt: expect.any(String) },
    })
  })

  it.each([
    ['descuento', 'discount' as const, 'PLAN_RETENTION_DISCOUNT'],
    ['pausa', 'pause' as const, 'PLAN_RETENTION_PAUSE'],
  ])('%s sin actor (llamador viejo): no truena y guarda staffId null', async (_n, offer, action) => {
    await expect(applyRetentionOffer(VENUE_ID, offer)).resolves.toBeDefined()
    expect(asiento(action).staffId).toBeNull()
  })

  it('controlador: POST …/plan/retention-offer manda el usuario de la sesión al servicio', async () => {
    const svc = jest.requireActual('@/services/dashboard/planState.service')
    const spy = jest.spyOn(svc, 'applyRetentionOffer').mockResolvedValue({ hasPlan: true } as never)
    const { applyVenueRetentionOffer } = jest.requireActual('@/controllers/dashboard/venue.dashboard.controller')
    const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn() }
    const next = jest.fn()

    await applyVenueRetentionOffer(
      { params: { venueId: VENUE_ID }, body: { offer: 'pause' }, authContext: { userId: 'staff-1' } } as any,
      res,
      next,
    )

    expect(next).not.toHaveBeenCalled()
    expect(spy).toHaveBeenCalledWith(VENUE_ID, 'pause', 'staff-1')
    expect(res.status).toHaveBeenCalledWith(200)
    spy.mockRestore()
  })
})
