/**
 * Stripe PLATFORM webhook replay — idempotency + retry accounting
 *
 * Context (real gap found 2026-07-29): the platform webhook claims each event
 * with a `create` on a UNIQUE column, so ANY second call for the same event id
 * hit P2002 and returned early. That is correct for a duplicate delivery from
 * Stripe, but it also meant:
 *
 *   • the superadmin "retry" button did NOTHING while logging success, and
 *   • a FAILED row could never be reprocessed — and since the controller answers
 *     200 to Stripe even on failure, Stripe never redelivered either.
 *
 * These tests pin BOTH halves: the replay path must bypass the claim, and the
 * original delivery path must still reject duplicates.
 */

// ── Mocks ────────────────────────────────────────────────────────────────────
// Follows tests/unit/controllers/delivery-channels/deliverect.webhook.ack.test.ts:
// assert against mocked collaborators, not real Prisma.

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    webhookEvent: {
      create: jest.fn(),
      update: jest.fn(),
      findUnique: jest.fn(),
    },
    venue: { findUnique: jest.fn() },
    venueFeature: { findFirst: jest.fn(), updateMany: jest.fn() },
  },
}))

// The service pulls in the whole notification/email/socket stack at import time.
// None of it is exercised by an UNHANDLED event type (the `default:` branch),
// which is what these tests use as an inert vehicle.
jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}))
jest.mock('@/services/email.service', () => ({ __esModule: true, default: {} }))
jest.mock('@/services/access/planNotification.service', () => ({ resolvePlanNotificationTarget: jest.fn() }))
jest.mock('@/services/dashboard/notification.dashboard.service', () => ({ createNotification: jest.fn() }))
jest.mock('@/services/stripe.service', () => ({
  // 6ª auditoría: los handlers consultan el estado VIGENTE antes de activar.
  estadoDeLaSuscripcion: jest.fn().mockResolvedValue('active'),
  // 8ª auditoría: el handler lee la suscripción VIGENTE (status + trial_end). Este mock DELEGA en
  // `estadoDeLaSuscripcion`, así que un test que fije el estado controla los dos sin tocar nada más.
  // V5-A paso 6: la fila de plan sigue su camino sólo si la suscripción vende ese plan (por defecto, sí).
  suscripcionVendeElPlan: jest.fn().mockResolvedValue(true),
  entregarSuscripcionDePlan: jest.fn().mockResolvedValue(null),
  suscripcionVigente: jest.fn(async function (this: unknown, id: string) {
    const m = jest.requireMock('@/services/stripe.service') as { estadoDeLaSuscripcion: jest.Mock }
    return { status: await m.estadoDeLaSuscripcion(id), trialEnd: null }
  }),
  handlePaymentFailure: jest.fn(),
  generateBillingPortalUrl: jest.fn(),
  fulfillPlanCheckout: jest.fn(),
}))
jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { emitToVenue: jest.fn() } }))
jest.mock('@/services/dashboard/token-budget.service', () => ({ tokenBudgetService: {} }))
jest.mock('@/services/dashboard/creditPack.public.service', () => ({ fulfillPurchase: jest.fn() }))
jest.mock('@/services/dashboard/seatReconciliation.service', () => ({
  executeSeatReconciliation: jest.fn(),
}))

jest.mock('@/services/launchCampaigns/hybridLifecycle.service', () => ({ handleHybridStripeEvent: jest.fn().mockResolvedValue(false) }))
import { handleHybridStripeEvent } from '@/services/launchCampaigns/hybridLifecycle.service'

import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import {
  avisoQuedoGuardado,
  handleStripeWebhookEvent,
  replayStripeWebhookEvent,
  STRIPE_WEBHOOK_MAX_RETRIES,
} from '@/services/stripe.webhook.service'

const mockPrisma = prisma as unknown as {
  webhookEvent: { create: jest.Mock; update: jest.Mock; findUnique: jest.Mock }
}

/**
 * An event type NOT in the dispatcher's switch → hits `default:`, logs, and
 * proceeds straight to the SUCCESS bookkeeping. No business side effects, so it
 * isolates the claim/retry mechanics under test.
 */
const INERT_EVENT_TYPE = 'invoice.upcoming'

const storedEvent = (id = 'evt_test_1') => ({
  id,
  type: INERT_EVENT_TYPE,
  // No metadata.venueId and no `subscription` → the venue-enrichment block is
  // skipped, so `webhookEvent.update` is only called by the bookkeeping paths.
  data: { object: {} },
})

const row = (over: Partial<Record<string, unknown>> = {}) => ({
  id: 'whe_1',
  stripeEventId: 'evt_test_1',
  eventType: INERT_EVENT_TYPE,
  status: 'FAILED',
  retryCount: 0,
  payload: storedEvent(),
  ...over,
})

beforeEach(() => {
  jest.clearAllMocks()
  ;(handleHybridStripeEvent as jest.Mock).mockResolvedValue(false)
  ;(prisma.venueFeature.updateMany as jest.Mock)?.mockResolvedValue?.({ count: 1 })
  mockPrisma.webhookEvent.update.mockResolvedValue({})
  mockPrisma.webhookEvent.create.mockResolvedValue({ id: 'whe_new' })
})

describe('replayStripeWebhookEvent', () => {
  // ── 1. NEW FEATURE TESTS ───────────────────────────────────────────────────

  it('bypasses the idempotency claim — this is the whole bug: it must NOT call create()', async () => {
    mockPrisma.webhookEvent.findUnique.mockResolvedValue(row())

    const result = await replayStripeWebhookEvent('whe_1')

    expect(result).toEqual({ replayed: true })
    // Before the fix, the replay reached `create`, got P2002, and returned
    // early while the caller reported success.
    expect(mockPrisma.webhookEvent.create).not.toHaveBeenCalled()
  })

  it('counts the attempt BEFORE processing so a hard crash cannot crash-loop', async () => {
    mockPrisma.webhookEvent.findUnique.mockResolvedValue(row({ retryCount: 2 }))

    await replayStripeWebhookEvent('whe_1')

    // First update must be the RETRYING + increment claim-of-attempt, conditioned on the row being exactly as read.
    expect(mockPrisma.webhookEvent.update).toHaveBeenNthCalledWith(1, {
      where: { id: 'whe_1', status: 'FAILED', retryCount: 2 },
      data: { status: 'RETRYING', retryCount: { increment: 1 }, leaseUntil: expect.any(Date) },
    })
  })

  it('hz:e5b93316:D4 · si otro (otra pasada del conciliador o el reintento a mano) ya la tomó, no la procesa dos veces', async () => {
    mockPrisma.webhookEvent.findUnique.mockResolvedValue(row())
    // La fila ya no está como se leyó: otro la marcó RETRYING / le sumó el intento en medio. La base no encuentra la fila
    // con esas condiciones y Prisma contesta P2025.
    mockPrisma.webhookEvent.update.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('No record was found for an update.', { code: 'P2025', clientVersion: 'test' }),
    )

    const result = await replayStripeWebhookEvent('whe_1')

    expect(result).toEqual({ replayed: false, reason: 'CLAIMED_ELSEWHERE' })
    expect(mockPrisma.webhookEvent.update).toHaveBeenCalledTimes(1) // ni SUCCESS ni FAILED: nada se procesó
  })

  it('marks the row SUCCESS when the replay processes cleanly', async () => {
    mockPrisma.webhookEvent.findUnique.mockResolvedValue(row())

    await replayStripeWebhookEvent('whe_1')

    const successCall = mockPrisma.webhookEvent.update.mock.calls.find(([arg]) => arg?.data?.status === 'SUCCESS')
    expect(successCall).toBeDefined()
    expect(successCall![0].where).toEqual({ id: 'whe_1' })
  })

  it('refuses a row that already succeeded, without touching it', async () => {
    mockPrisma.webhookEvent.findUnique.mockResolvedValue(row({ status: 'SUCCESS' }))

    const result = await replayStripeWebhookEvent('whe_1')

    expect(result).toEqual({ replayed: false, reason: 'ALREADY_SUCCEEDED' })
    expect(mockPrisma.webhookEvent.update).not.toHaveBeenCalled()
  })

  it('refuses a row that exhausted its attempts, without touching it', async () => {
    mockPrisma.webhookEvent.findUnique.mockResolvedValue(row({ retryCount: STRIPE_WEBHOOK_MAX_RETRIES }))

    const result = await replayStripeWebhookEvent('whe_1')

    expect(result).toEqual({ replayed: false, reason: 'MAX_RETRIES_EXHAUSTED' })
    expect(mockPrisma.webhookEvent.update).not.toHaveBeenCalled()
  })

  it('throws when the row does not exist', async () => {
    mockPrisma.webhookEvent.findUnique.mockResolvedValue(null)

    await expect(replayStripeWebhookEvent('nope')).rejects.toThrow('Webhook event not found')
  })

  it('does NOT double-count the attempt when the replay fails', async () => {
    mockPrisma.webhookEvent.findUnique.mockResolvedValue(row())
    // Force the dispatcher into its catch by failing the SUCCESS bookkeeping
    // write (call #2 — call #1 is the RETRYING claim-of-attempt).
    mockPrisma.webhookEvent.update
      .mockResolvedValueOnce({}) // 1: RETRYING + increment
      .mockRejectedValueOnce(new Error('db blip')) // 2: SUCCESS write fails
      .mockResolvedValue({}) // 3: FAILED write
    mockPrisma.webhookEvent.findUnique.mockResolvedValue(row())

    await expect(replayStripeWebhookEvent('whe_1')).rejects.toThrow('db blip')

    const failedCall = mockPrisma.webhookEvent.update.mock.calls.find(([arg]) => arg?.data?.status === 'FAILED')
    expect(failedCall).toBeDefined()
    // `undefined` = leave the column alone. The attempt was already counted
    // up-front; incrementing again would burn two attempts per replay.
    expect(failedCall![0].data.retryCount).toBeUndefined()
  })
})

describe('hz:e5b93316:D4 · «tomado hasta»: un aviso en curso no lo toma nadie más', () => {
  const MIN = 60 * 1000
  const enMin = (m: number) => new Date(Date.now() + m * MIN)

  it('una repetición que encuentra el aviso RETRYING con su plazo vigente no lo toca (otra pasada, otro proceso o el botón)', async () => {
    mockPrisma.webhookEvent.findUnique.mockResolvedValue(
      row({ status: 'RETRYING', retryCount: 1, leaseUntil: enMin(7), createdAt: enMin(-60) }),
    )

    expect(await replayStripeWebhookEvent('whe_1')).toEqual({ replayed: false, reason: 'CLAIMED_ELSEWHERE' })
    expect(await replayStripeWebhookEvent('whe_1', { forzadoPorPersona: true })).toEqual({ replayed: false, reason: 'CLAIMED_ELSEWHERE' })
    expect(mockPrisma.webhookEvent.update).not.toHaveBeenCalled()
  })

  it('una fila PENDING sin plazo (la escribió el código de antes) y de hace 2 min se toma por en curso', async () => {
    mockPrisma.webhookEvent.findUnique.mockResolvedValue(row({ status: 'PENDING', leaseUntil: null, createdAt: enMin(-2) }))

    expect(await replayStripeWebhookEvent('whe_1')).toEqual({ replayed: false, reason: 'CLAIMED_ELSEWHERE' })
    expect(mockPrisma.webhookEvent.update).not.toHaveBeenCalled()
  })

  it('una fila PENDING con el plazo vencido (el proceso murió) se repite y queda tomada 10 min', async () => {
    mockPrisma.webhookEvent.findUnique.mockResolvedValue(row({ status: 'PENDING', leaseUntil: enMin(-1), createdAt: enMin(-11) }))

    expect(await replayStripeWebhookEvent('whe_1')).toEqual({ replayed: true })
    const plazo = mockPrisma.webhookEvent.update.mock.calls[0][0].data.leaseUntil as Date
    expect(plazo.getTime()).toBeGreaterThan(Date.now() + 9 * MIN)
    expect(plazo.getTime()).toBeLessThanOrEqual(Date.now() + 10 * MIN)
  })

  it('la primera entrega deja el aviso tomado 10 min, y al terminar (bien o mal) lo suelta', async () => {
    await handleStripeWebhookEvent(storedEvent() as any)
    const plazo = mockPrisma.webhookEvent.create.mock.calls[0][0].data.leaseUntil as Date
    expect(plazo.getTime()).toBeGreaterThan(Date.now() + 9 * MIN)
    const exito = mockPrisma.webhookEvent.update.mock.calls.find(([arg]) => arg?.data?.status === 'SUCCESS')
    expect(exito![0].data.leaseUntil).toBeNull()

    jest.clearAllMocks()
    mockPrisma.webhookEvent.create.mockResolvedValue({ id: 'whe_new' })
    mockPrisma.webhookEvent.update.mockRejectedValueOnce(new Error('db blip')).mockResolvedValue({})
    await expect(handleStripeWebhookEvent(storedEvent() as any)).rejects.toThrow('db blip')
    const falla = mockPrisma.webhookEvent.update.mock.calls.find(([arg]) => arg?.data?.status === 'FAILED')
    expect(falla![0].data.leaseUntil).toBeNull()
  })
})

describe('hz:e5b93316:D4 · ¿quedó guardado el aviso que falló?', () => {
  it('sí, si su fila se creó antes de que fallara el proceso', async () => {
    mockPrisma.webhookEvent.update.mockRejectedValueOnce(new Error('handler blew up')).mockResolvedValue({})
    const error = await handleStripeWebhookEvent(storedEvent() as any).catch(e => e)
    expect(avisoQuedoGuardado(error)).toBe(true)
  })

  it('no, si lo que falló fue crear su fila', async () => {
    mockPrisma.webhookEvent.create.mockRejectedValueOnce(new Error("Can't reach database server"))
    const error = await handleStripeWebhookEvent(storedEvent() as any).catch(e => e)
    expect(avisoQuedoGuardado(error)).toBe(false)
    expect(avisoQuedoGuardado('no es un error')).toBe(false)
  })
})

describe('handleStripeWebhookEvent — regression: duplicate protection stays intact', () => {
  // ── 2. REGRESSION TESTS ────────────────────────────────────────────────────

  it('still claims the event with create() on a normal delivery', async () => {
    await handleStripeWebhookEvent(storedEvent() as any)

    expect(mockPrisma.webhookEvent.create).toHaveBeenCalledTimes(1)
    expect(mockPrisma.webhookEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ stripeEventId: 'evt_test_1', status: 'PENDING' }) }),
    )
  })

  it('still short-circuits a duplicate delivery on P2002 and does no work', async () => {
    mockPrisma.webhookEvent.create.mockRejectedValue(Object.assign(new Error('dup'), { code: 'P2002' }))

    await expect(handleStripeWebhookEvent(storedEvent() as any)).resolves.toBeUndefined()

    // No bookkeeping at all — the other instance owns this event.
    expect(mockPrisma.webhookEvent.update).not.toHaveBeenCalled()
  })

  it('rethrows a non-P2002 claim error instead of swallowing it', async () => {
    mockPrisma.webhookEvent.create.mockRejectedValue(Object.assign(new Error('boom'), { code: 'P1001' }))

    await expect(handleStripeWebhookEvent(storedEvent() as any)).rejects.toThrow('boom')
  })

  it('DOES count the attempt on a normal delivery failure (unchanged behaviour)', async () => {
    mockPrisma.webhookEvent.update
      .mockRejectedValueOnce(new Error('db blip')) // SUCCESS write fails
      .mockResolvedValue({}) // FAILED write
    mockPrisma.webhookEvent.findUnique.mockResolvedValue({ retryCount: 1 })

    await expect(handleStripeWebhookEvent(storedEvent() as any)).rejects.toThrow('db blip')

    const failedCall = mockPrisma.webhookEvent.update.mock.calls.find(([arg]) => arg?.data?.status === 'FAILED')
    expect(failedCall).toBeDefined()
    expect(failedCall![0].data.retryCount).toEqual({ increment: 1 })
  })
})

/**
 * 🔴 SEXTA AUDITORÍA (Codex xhigh, 19-sep): agotar los reintentos AUTOMÁTICOS bloqueaba también a
 * la persona.
 *
 * `replayStripeWebhookEvent` cortaba con `MAX_RETRIES_EXHAUSTED` sin distinguir quién llama. El
 * tope existe para que el cron no entre en bucle, no para impedirle a un humano recuperar un
 * evento cuando el problema de fondo ya se resolvió (Stripe se recuperó, se arregló un dato).
 *
 * Importa ahora más que antes: desde esta misma auditoría, una recuperación de pago que no pueda
 * consultar a Stripe deja el registro suspendido, y sin salida manual el cliente se queda
 * bloqueado esperando un evento que ya no va a llegar.
 */
describe('el tope de reintentos no puede bloquear a una persona', () => {
  it('🔴 el cron SÍ se detiene al agotar los intentos', async () => {
    ;(prisma.webhookEvent.findUnique as jest.Mock).mockResolvedValue({
      id: 'we1',
      stripeEventId: 'evt_1',
      eventType: 'invoice.payment_succeeded',
      status: 'FAILED',
      retryCount: STRIPE_WEBHOOK_MAX_RETRIES,
      payload: {},
    })

    const r = await replayStripeWebhookEvent('we1')

    expect(r).toMatchObject({ replayed: false, reason: 'MAX_RETRIES_EXHAUSTED' })
  })

  it('🔴 una persona SÍ puede reintentarlo aunque estén agotados', async () => {
    ;(prisma.webhookEvent.findUnique as jest.Mock).mockResolvedValue({
      id: 'we1',
      stripeEventId: 'evt_1',
      eventType: 'invoice.payment_succeeded',
      status: 'FAILED',
      retryCount: STRIPE_WEBHOOK_MAX_RETRIES + 3,
      payload: {
        type: 'invoice.payment_succeeded',
        data: { object: { id: 'in_1', currency: 'mxn', amount_paid: 0, subscription: null, metadata: {} } },
      },
    })

    const r = await replayStripeWebhookEvent('we1', { forzadoPorPersona: true })

    expect(r.reason).not.toBe('MAX_RETRIES_EXHAUSTED')
  })

  it('un evento ya exitoso no se reintenta ni forzándolo (eso sí sería cobrar dos veces)', async () => {
    ;(prisma.webhookEvent.findUnique as jest.Mock).mockResolvedValue({
      id: 'we1',
      stripeEventId: 'evt_1',
      eventType: 'invoice.payment_succeeded',
      status: 'SUCCESS',
      retryCount: 0,
      payload: {},
    })

    const r = await replayStripeWebhookEvent('we1', { forzadoPorPersona: true })

    expect(r).toMatchObject({ replayed: false, reason: 'ALREADY_SUCCEEDED' })
  })
})

describe('hybrid webhook monitoring', () => {
  it('retains SUCCESS bookkeeping when a hybrid event bypasses legacy feature handlers', async () => {
    ;(handleHybridStripeEvent as jest.Mock).mockResolvedValue(true)
    await handleStripeWebhookEvent(storedEvent() as any)
    expect(handleHybridStripeEvent).toHaveBeenCalled()
    expect(mockPrisma.webhookEvent.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'SUCCESS' }) }),
    )
  })
  it('persists hybrid delivery failures for the existing replay job', async () => {
    ;(handleHybridStripeEvent as jest.Mock).mockRejectedValue(new Error('hybrid delivery failed'))
    await expect(handleStripeWebhookEvent(storedEvent() as any)).rejects.toThrow('hybrid delivery failed')
    expect(mockPrisma.webhookEvent.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'FAILED' }) }),
    )
  })
})

/**
 * Planes editables F2 (Task 9): un cambio de plan hecho fuera de Avoqado entra con la versión que regía en la FECHA del aviso de
 * Stripe (`event.created`), también cuando el aviso se reprocesa días después desde lo guardado.
 */
describe('Task 9: la fecha del aviso viaja hasta la entrega', () => {
  const CREADO = 1_763_208_000 // 2025-11-15T12:00:00Z
  const avisoDeCambio = {
    id: 'evt_cambio',
    type: 'customer.subscription.updated',
    created: CREADO,
    data: { object: { id: 'sub_s', status: 'active', trial_end: null } },
  }

  beforeEach(() => {
    ;(prisma.venueFeature.findFirst as jest.Mock).mockResolvedValue({
      id: 'vf-pro',
      venueId: 'v1',
      featureId: 'feat_pro',
      active: true,
      suspendedAt: null,
      updatedAt: new Date(),
      feature: { code: 'PLAN_PRO' },
      venue: { status: 'ACTIVE' },
    })
    const stripeService = jest.requireMock('@/services/stripe.service')
    stripeService.suscripcionVendeElPlan.mockResolvedValue(false)
  })
  afterEach(() => {
    jest.requireMock('@/services/stripe.service').suscripcionVendeElPlan.mockResolvedValue(true)
  })

  it('la entrega recibe la fecha del aviso (event.created), en la entrega y en el reproceso de lo guardado', async () => {
    const { entregarSuscripcionDePlan } = jest.requireMock('@/services/stripe.service')

    await handleStripeWebhookEvent(avisoDeCambio as any)
    mockPrisma.webhookEvent.findUnique.mockResolvedValue(row({ eventType: avisoDeCambio.type, payload: avisoDeCambio }))
    await replayStripeWebhookEvent('whe_1')

    expect(entregarSuscripcionDePlan).toHaveBeenCalledTimes(2)
    for (const [entrada] of entregarSuscripcionDePlan.mock.calls)
      expect(entrada).toEqual({
        venueId: 'v1',
        subscriptionId: 'sub_s',
        detectedBy: 'customer.subscription.updated',
        fechaDelAviso: new Date(CREADO * 1000),
      })
  })
})

/**
 * Ola 8b (Planes libres D): la entrega clásica de un negocio con contratos nuevos espera los candados del plan, y si vencen lanza 409
 * `COBRO_EN_CURSO`. Ese aviso NO puede quedar como procesado: queda FAILED (con su intento contado) y el reproceso lo repite. El
 * controlador contesta 200 a Stripe a propósito; quien lo reintenta es `stripe-webhook-reconciliation`.
 */
describe('ola 8b · COBRO_EN_CURSO en la entrega clásica no se traga el aviso', () => {
  const compraDelPro = {
    id: 'evt_compra_pro',
    type: 'checkout.session.completed',
    data: { object: { id: 'cs_pro', metadata: { tierCode: 'PLAN_PRO', venueId: 'v1', interval: 'month' } } },
  }
  const cobroEnCurso = () => Object.assign(new Error('Hay un cobro en curso'), { statusCode: 409, code: 'COBRO_EN_CURSO' })
  const fulfill = () => (jest.requireMock('@/services/stripe.service') as { fulfillPlanCheckout: jest.Mock }).fulfillPlanCheckout
  const estados = () => mockPrisma.webhookEvent.update.mock.calls.map(([arg]) => arg?.data?.status).filter(Boolean)

  it('queda FAILED con su intento contado, nunca SUCCESS, y el error sube', async () => {
    fulfill().mockRejectedValueOnce(cobroEnCurso())

    await expect(handleStripeWebhookEvent(compraDelPro as any)).rejects.toMatchObject({ code: 'COBRO_EN_CURSO' })

    expect(estados()).toEqual(['FAILED'])
    const failed = mockPrisma.webhookEvent.update.mock.calls.find(([arg]) => arg?.data?.status === 'FAILED')
    expect(failed![0].data.retryCount).toEqual({ increment: 1 })
  })

  it('el reproceso lo vuelve a intentar y, con los candados libres, lo entrega', async () => {
    mockPrisma.webhookEvent.findUnique.mockResolvedValue(
      row({ eventType: 'checkout.session.completed', stripeEventId: compraDelPro.id, retryCount: 1, payload: compraDelPro }),
    )
    fulfill().mockResolvedValueOnce(null)

    expect(await replayStripeWebhookEvent('whe_1')).toEqual({ replayed: true })
    expect(fulfill()).toHaveBeenCalledWith(expect.objectContaining({ id: 'cs_pro' }), undefined)
    expect(estados()).toEqual(['RETRYING', 'SUCCESS'])
  })
})
