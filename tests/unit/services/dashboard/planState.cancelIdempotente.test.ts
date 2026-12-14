/**
 * Plan Básico · full-testing del 17-nov: un doble clic en «Terminar mi Pro al acabar el periodo» mandó dos
 * `POST /plan/downgrade` y salieron 2 PLAN_CANCEL_SCHEDULED, 2 correos y 2 códigos promocionales en Stripe.
 *
 * `/plan/cancel` y `/plan/downgrade` pasan por `cancelPlan`: si la suscripción YA está en `cancel_at_period_end`, se
 * contesta el estado actual sin volver a tocar Stripe, sin ActivityLog, sin correo y sin código. Dos peticiones a la vez
 * se ordenan con un candado por negocio (`pg_advisory_xact_lock`): la segunda lee lo que dejó la primera.
 */
import { prismaMock } from '../../../__helpers__/setup'
import * as stripeService from '@/services/stripe.service'
import { cancelPlan, reactivatePlan } from '@/services/dashboard/planState.service'
import { scheduleDowngradeToFree } from '@/services/dashboard/seatReconciliation.service'
import { logAction } from '@/services/dashboard/activity-log.service'
import emailService from '@/services/email.service'

jest.mock('@/services/stripe.service')
jest.mock('@/services/email.service', () => ({ __esModule: true, default: { sendPlanCancellationEmail: jest.fn() } }))
jest.mock('@/services/access/planNotification.service', () => ({
  resolvePlanNotificationTarget: jest.fn().mockResolvedValue({ email: 'duena@negocio.mx', locale: 'es', venueName: 'Estética Luna' }),
}))
const mockStripe = stripeService as jest.Mocked<typeof stripeService>

const DAY = 86400000
const FIN = new Date(Date.now() + 10 * DAY)
const filaPro = {
  id: 'vf_1',
  active: true,
  endDate: null,
  suspendedAt: null,
  gracePeriodEndsAt: null,
  monthlyPrice: { toNumber: () => 999 },
  stripeSubscriptionId: 'sub_123',
  updatedAt: new Date(),
  feature: { code: 'PLAN_PRO', name: 'Plan Pro' },
}

/** La suscripción de Stripe como estado: `setSubscriptionCancelAtPeriodEnd` la cambia, tras un viaje de red. */
let cancelando = false
const sub = () => ({
  status: 'active',
  cancelAtPeriodEnd: cancelando,
  currentPeriodEnd: FIN,
  createdAt: new Date(Date.now() - 90 * DAY),
  hasActiveDiscount: false,
  pausedUntil: null,
  interval: 'month' as const,
  grossAmountCents: 115884,
  descuento: null,
})
const red = () => new Promise(resolve => setTimeout(resolve, 5))

/**
 * Postgres en miniatura: `pg_advisory_xact_lock` espera a que suelte la transacción que lo tiene, y se suelta al terminar
 * esa transacción. Sin esto el mock global corre las dos transacciones a la vez y no prueba nada.
 */
function conCandadosDePostgres() {
  const tomados = new Map<string, Promise<void>>()
  prismaMock.$transaction.mockImplementation(async (cuerpo: (tx: unknown) => Promise<unknown>) => {
    const soltar: Array<() => void> = []
    const tx = {
      ...prismaMock,
      $queryRaw: async (strings: TemplateStringsArray, ...valores: unknown[]) => {
        if (!strings.join('?').includes('pg_advisory_xact_lock')) return []
        const llave = String(valores[0])
        while (tomados.has(llave)) await tomados.get(llave)
        let libre: () => void = () => undefined
        tomados.set(
          llave,
          new Promise<void>(resolve => {
            libre = () => {
              tomados.delete(llave)
              resolve()
            }
          }),
        )
        soltar.push(libre)
        return [{ pg_advisory_xact_lock: '' }]
      },
      $executeRaw: async () => 0,
    }
    try {
      return await cuerpo(tx)
    } finally {
      soltar.forEach(fn => fn())
    }
  })
}

beforeEach(() => {
  cancelando = false
  prismaMock.contratoLocal.findMany.mockReset().mockResolvedValue([] as never)
  prismaMock.venueFeature.findMany.mockResolvedValue([filaPro] as never)
  prismaMock.venue.findUnique.mockResolvedValue({
    id: 'v1',
    slug: 'luna',
    timezone: 'America/Mexico_City',
    stripeCustomerId: 'cus_1',
  } as never)
  prismaMock.venue.update.mockResolvedValue({} as never)
  prismaMock.staffVenue.findMany.mockResolvedValue([] as never)
  prismaMock.staffVenue.findFirst.mockResolvedValue(null)
  prismaMock.staffVenue.count.mockResolvedValue(1)
  mockStripe.retrievePlanSubscription.mockImplementation(async () => {
    await red()
    return sub() as never
  })
  mockStripe.setSubscriptionCancelAtPeriodEnd.mockImplementation(async (_id: string, cancel: boolean) => {
    await red()
    cancelando = cancel
    return {} as never
  })
  mockStripe.createWinbackPromotionCode.mockResolvedValue({ code: 'REGRESA-1' } as never)
  ;(logAction as jest.Mock).mockClear()
  ;(emailService.sendPlanCancellationEmail as jest.Mock).mockClear()
  conCandadosDePostgres()
})

const cancelaciones = () => (logAction as jest.Mock).mock.calls.filter(([e]) => e.action === 'PLAN_CANCEL_SCHEDULED')

describe('«Terminar mi Pro» / «Cancelar plan» son idempotentes', () => {
  it('🔴 doble clic: dos `/plan/downgrade` a la vez → UN cambio en Stripe, UN ActivityLog, UN correo, UN código', async () => {
    const estados = await Promise.all([
      scheduleDowngradeToFree('v1', [], { purpose: 'BASIC_PLAN' }),
      scheduleDowngradeToFree('v1', [], { purpose: 'BASIC_PLAN' }),
    ])
    expect(mockStripe.setSubscriptionCancelAtPeriodEnd).toHaveBeenCalledTimes(1)
    expect(cancelaciones()).toHaveLength(1)
    expect(emailService.sendPlanCancellationEmail).toHaveBeenCalledTimes(1)
    expect(mockStripe.createWinbackPromotionCode).toHaveBeenCalledTimes(1)
    // Los dos contestan el estado actual: el plan termina al acabar el periodo.
    expect(estados.map(e => e.cancelAtPeriodEnd)).toEqual([true, true])
  })

  it('🔴 dos `/plan/cancel` a la vez → lo mismo', async () => {
    await Promise.all([cancelPlan('v1', {}), cancelPlan('v1', {})])
    expect(mockStripe.setSubscriptionCancelAtPeriodEnd).toHaveBeenCalledTimes(1)
    expect(cancelaciones()).toHaveLength(1)
    expect(emailService.sendPlanCancellationEmail).toHaveBeenCalledTimes(1)
  })

  it('ya terminaba al acabar el periodo → contesta el estado actual sin tocar Stripe, sin ActivityLog ni correo', async () => {
    cancelando = true
    const estado = await cancelPlan('v1', { purpose: 'BASIC_PLAN' })
    expect(estado.cancelAtPeriodEnd).toBe(true)
    expect(mockStripe.setSubscriptionCancelAtPeriodEnd).not.toHaveBeenCalled()
    expect(cancelaciones()).toHaveLength(0)
    expect(emailService.sendPlanCancellationEmail).not.toHaveBeenCalled()
    expect(mockStripe.createWinbackPromotionCode).not.toHaveBeenCalled()
  })

  it('regresión: la primera cancelación sí cambia Stripe, deja su ActivityLog y manda su correo', async () => {
    await cancelPlan('v1', { reason: 'TOO_EXPENSIVE' } as never)
    expect(mockStripe.setSubscriptionCancelAtPeriodEnd).toHaveBeenCalledTimes(1)
    expect(cancelaciones()).toHaveLength(1)
    expect(emailService.sendPlanCancellationEmail).toHaveBeenCalledTimes(1)
  })

  it('regresión: reactivar después de cancelar sigue quitando el `cancel_at_period_end`', async () => {
    await cancelPlan('v1', {})
    await reactivatePlan('v1')
    expect(mockStripe.setSubscriptionCancelAtPeriodEnd).toHaveBeenLastCalledWith('sub_123', false)
    expect((logAction as jest.Mock).mock.calls.map(([e]) => e.action)).toEqual(['PLAN_CANCEL_SCHEDULED', 'PLAN_REACTIVATED'])
  })

  // C14 (Codex b1b r1 #14): reactivar la renovación clásica encima de una obligación local volvería a cobrar dos planes.
  describe('C14: con un plan local vigente (prueba, prepago o cortesía)', () => {
    const obligacion = { tipo: 'PRUEBA', endsAt: new Date(Date.now() + 20 * DAY), endedAt: null }

    it('reactivar → 409 PLAN_LOCAL_VIGENTE, sin tocar Stripe ni dejar ActivityLog', async () => {
      cancelando = true
      prismaMock.contratoLocal.findMany.mockResolvedValue([obligacion] as never)
      await expect(reactivatePlan('v1')).rejects.toMatchObject({
        statusCode: 409,
        code: 'PLAN_LOCAL_VIGENTE',
        message: 'Este negocio ya tiene un plan vigente. Para cambiarlo, espera a que termine o escríbenos.',
      })
      expect(mockStripe.setSubscriptionCancelAtPeriodEnd).not.toHaveBeenCalled()
      expect(mockStripe.retrievePlanSubscription).not.toHaveBeenCalled()
      expect(logAction).not.toHaveBeenCalled()
    })

    it('cancelar (programar la baja) sigue pasando siempre', async () => {
      prismaMock.contratoLocal.findMany.mockResolvedValue([obligacion] as never)
      await cancelPlan('v1', {})
      expect(mockStripe.setSubscriptionCancelAtPeriodEnd).toHaveBeenCalledWith('sub_123', true)
    })
  })

  // D8 (Codex b1b r4 #1, r5 #3–#4): una reactivación que no terminó pudo dejar su escritura de Stripe en vuelo; deja la marca que
  // lee el vigilante de planes libres. De mejor esfuerzo: el error que ve la dueña es el mismo.
  describe('D8: la marca de «Reactivar» sin confirmar', () => {
    const marcas = () =>
      (prismaMock.activityLog.create as jest.Mock).mock.calls.filter(([a]) => a.data.action === 'PLAN_REACTIVATION_UNCONFIRMED')
    beforeEach(() => (prismaMock.activityLog.create as jest.Mock).mockReset().mockResolvedValue({} as never))

    it('🔴 la transacción se agota (P2028) → la marca con su suscripción, y el mismo error para la dueña', async () => {
      cancelando = true
      const plazo = Object.assign(new Error('Transaction already closed'), { code: 'P2028' })
      mockStripe.setSubscriptionCancelAtPeriodEnd.mockRejectedValueOnce(plazo)
      await expect(reactivatePlan('v1')).rejects.toBe(plazo)
      expect(marcas()).toHaveLength(1)
      expect(marcas()[0][0].data).toMatchObject({
        venueId: 'v1',
        entity: 'VenueFeature',
        entityId: 'vf_1',
        data: { subscriptionId: 'sub_123' },
      })
    })

    it('si la marca no se puede escribir, el error de la dueña no cambia', async () => {
      const plazo = Object.assign(new Error('Transaction already closed'), { code: 'P2028' })
      mockStripe.setSubscriptionCancelAtPeriodEnd.mockRejectedValueOnce(plazo)
      ;(prismaMock.activityLog.create as jest.Mock).mockRejectedValueOnce(new Error('base caída'))
      await expect(reactivatePlan('v1')).rejects.toBe(plazo)
    })

    it('el 409 PLAN_LOCAL_VIGENTE no llegó a Stripe: sin marca', async () => {
      prismaMock.contratoLocal.findMany.mockResolvedValue([
        { tipo: 'PRUEBA', endsAt: new Date(Date.now() + 20 * DAY), endedAt: null },
      ] as never)
      await expect(reactivatePlan('v1')).rejects.toMatchObject({ code: 'PLAN_LOCAL_VIGENTE' })
      expect(marcas()).toHaveLength(0)
    })

    it('una reactivación que sí terminó y una cancelación que falla no dejan marca', async () => {
      cancelando = true
      await reactivatePlan('v1')
      mockStripe.setSubscriptionCancelAtPeriodEnd.mockRejectedValueOnce(new Error('stripe caído'))
      await expect(cancelPlan('v1', {})).rejects.toThrow('stripe caído')
      expect(marcas()).toHaveLength(0)
    })
  })

  it('regresión: si Stripe no contesta la lectura previa, la cancelación sigue (como antes)', async () => {
    mockStripe.retrievePlanSubscription.mockRejectedValueOnce(new Error('stripe caído'))
    await cancelPlan('v1', {})
    expect(mockStripe.setSubscriptionCancelAtPeriodEnd).toHaveBeenCalledWith('sub_123', true)
  })
})
