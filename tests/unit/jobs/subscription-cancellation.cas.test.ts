/**
 * R0 del rediseño de la compra (Codex, 21-sep-2026): el job de cancelación escribía por `id` LO QUE LEYÓ,
 * sin comprobar que la fila siguiera igual. Dos ventanas reales:
 *
 * - Rama de suspendidas: cancela `sub_vieja` en Stripe y luego limpia el vínculo por `id`. Si entre las dos
 *   se ligó una recompra (`sub_nueva`), borraba el vínculo NUEVO: la suscripción recién pagada quedaba sin
 *   representación local.
 * - Rama de trials locales: lee un trial vencido sin Stripe y lo desactiva por `id`. Si entre las dos una
 *   compra lo convirtió en pagado, le apagaba el acceso recién comprado (y le mandaba «tu prueba terminó»).
 */
const mockSubCancel = jest.fn()
jest.mock('stripe', () => jest.fn().mockImplementation(() => ({ subscriptions: { retrieve: jest.fn(), cancel: mockSubCancel } })))
jest.mock('@/config/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }))
const mockTrialEmail = jest.fn().mockResolvedValue(true)
const mockCanceledEmail = jest.fn().mockResolvedValue(true)
jest.mock('@/services/email.service', () => ({
  __esModule: true,
  default: {
    sendTrialExpiredEmail: (...a: unknown[]) => mockTrialEmail(...a),
    sendSubscriptionCanceledEmail: (...a: unknown[]) => mockCanceledEmail(...a),
  },
}))
jest.mock('@/observability/jobContext', () => ({ scheduleJob: jest.fn() }))
jest.mock('@/services/stripe.service', () => ({ __esModule: true, estadoDeLaSuscripcion: jest.fn().mockResolvedValue('unpaid') }))
jest.mock('@/services/access/planNotification.service', () => ({
  resolvePlanNotificationTarget: jest.fn().mockResolvedValue({ email: 'dueno@cafe.mx', locale: 'es' }),
}))

// B4 Task 2: la versión del editor que rige (nula = sin versión). Lo demás de planOffer, real.
const mockVersionQueCobra = jest.fn().mockResolvedValue(null)
jest.mock('@/services/billing/planOffer', () => ({
  ...jest.requireActual('@/services/billing/planOffer'),
  versionQueCobra: (...a: unknown[]) => mockVersionQueCobra(...a),
}))

import prisma from '@/utils/prismaClient'
import { CATEGORIA_CANCELADA_CON_PAGO_RECUPERADO, SubscriptionCancellationJob } from '@/jobs/subscription-cancellation.job'

const venue = { id: 'v1', name: 'Cafe', organization: { id: 'o1', email: 'o@b.c' } }
const suspendida = {
  id: 'vf1',
  venueId: 'v1',
  stripeSubscriptionId: 'sub_vieja',
  active: false,
  suspendedAt: new Date('2026-09-01T00:00:00Z'),
  gracePeriodEndsAt: new Date('2026-09-02T00:00:00Z'),
  feature: { id: 'f1', code: 'INVENTORY_TRACKING', name: 'Inventario' },
  venue,
}
const trialVencido = {
  id: 'vf2',
  venueId: 'v1',
  stripeSubscriptionId: null,
  active: true,
  endDate: new Date('2026-09-10T00:00:00Z'),
  feature: { id: 'f2', code: 'LOYALTY_PROGRAM', name: 'Lealtad' },
  venue,
}

const updateMany = () => prisma.venueFeature.updateMany as jest.Mock
const casos = () => prisma.moneyAnomaly.createMany as jest.Mock

beforeEach(() => {
  jest.clearAllMocks()
  mockSubCancel.mockReset()
  ;(prisma.venueFeature.findMany as jest.Mock).mockImplementation(async (args: any) =>
    args?.where?.suspendedAt ? [suspendida] : args?.where?.stripeSubscriptionId === null ? [trialVencido] : [],
  )
  ;(prisma.venueFeature.update as jest.Mock).mockResolvedValue({})
  updateMany().mockResolvedValue({ count: 1 })
  casos().mockResolvedValue({ count: 1 })
})

describe('R0 · el job de cancelación escribe sólo si la fila sigue siendo la que procesó', () => {
  it('🔴 tras cancelar, limpia el vínculo SÓLO si sigue apuntando a la suscripción cancelada', async () => {
    await new SubscriptionCancellationJob().runNow()

    expect(mockSubCancel).toHaveBeenCalledWith('sub_vieja', expect.anything())
    expect(updateMany()).toHaveBeenCalledWith(
      expect.objectContaining({
        // Codex b1d r9 #2: también la misma suspensión que se leyó (si el pago se recuperó, la fila ya no está suspendida).
        where: { id: 'vf1', stripeSubscriptionId: 'sub_vieja', active: false, suspendedAt: suspendida.suspendedAt },
        data: expect.objectContaining({ stripeSubscriptionId: null }),
      }),
    )
    // Nunca por id a secas: ése es el que borraba el vínculo nuevo.
    expect(prisma.venueFeature.update).not.toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'vf1' } }))
  })

  it('🔴 un trial vencido se apaga SÓLO si sigue siendo trial local vencido', async () => {
    await new SubscriptionCancellationJob().runNow()

    expect(updateMany()).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 'vf2', stripeSubscriptionId: null, active: true, endDate: expect.anything() }),
        data: { active: false },
      }),
    )
  })

  it('🔴 si mientras tanto se compró (el CAS no encontró la fila), NO avisa «tu prueba terminó»', async () => {
    updateMany().mockResolvedValue({ count: 0 })

    await new SubscriptionCancellationJob().runNow()

    expect(mockTrialEmail).not.toHaveBeenCalled()
  })

  it('🔴 si el vínculo cambió (recompra), NO avisa «tu suscripción se canceló» al negocio que acaba de pagar', async () => {
    ;(prisma.venueFeature.findMany as jest.Mock).mockImplementation(async (args: any) => (args?.where?.suspendedAt ? [suspendida] : []))
    updateMany().mockResolvedValue({ count: 0 })

    await new SubscriptionCancellationJob().runNow()

    expect(mockSubCancel).toHaveBeenCalledWith('sub_vieja', expect.anything())
    expect(mockCanceledEmail).not.toHaveBeenCalled()
    // Una recompra no es un cobro recuperado: no abre caso de dinero.
    expect(casos()).not.toHaveBeenCalled()
  })
})

describe('Codex b1d r9 #2 · el pago se recuperó entre la lectura y la limpieza', () => {
  it('🔴 la fila volvió a activa con la misma suscripción y Stripe dice «canceled»: no se toca, no hay correo y se grita', async () => {
    ;(prisma.venueFeature.findMany as jest.Mock).mockImplementation(async (args: any) => (args?.where?.suspendedAt ? [suspendida] : []))
    updateMany().mockResolvedValue({ count: 0 })
    mockSubCancel.mockResolvedValueOnce({ id: 'sub_vieja', status: 'canceled' })
    ;(prisma.venueFeature.findUnique as jest.Mock).mockResolvedValueOnce({ stripeSubscriptionId: 'sub_vieja', active: true })
    const logger = (await import('@/config/logger')).default

    await new SubscriptionCancellationJob().runNow()

    expect(mockCanceledEmail).not.toHaveBeenCalled()
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('pago se recuperó'),
      expect.objectContaining({ venueFeatureId: 'vf1', subscriptionId: 'sub_vieja', estadoEnStripe: 'canceled' }),
    )
    // Ola 9b: además del log, un caso en la bandeja de casos de dinero, con la suscripción como llave (otra pasada no lo duplica).
    expect(casos()).toHaveBeenCalledTimes(1)
    expect(casos()).toHaveBeenCalledWith({
      data: [
        {
          category: CATEGORIA_CANCELADA_CON_PAGO_RECUPERADO,
          stripeEventId: 'sub_vieja',
          venueId: 'v1',
          amount: null,
          expectedState: {
            subscriptionId: 'sub_vieja',
            venueFeatureId: 'vf1',
            featureCode: 'INVENTORY_TRACKING',
            esperado: 'suscripción activa tras pagar',
          },
          observedState: { estadoEnStripe: 'canceled', filaActiva: true },
          reservationId: null,
        },
      ],
      skipDuplicates: true,
    })
    expect(CATEGORIA_CANCELADA_CON_PAGO_RECUPERADO).toBe('SUBSCRIPTION_CANCELED_AFTER_PAYMENT_RECOVERED')
  })

  it('🔴 si la base no deja abrir el caso, se grita y el job sigue con las demás filas', async () => {
    const otra = { ...suspendida, id: 'vf9', stripeSubscriptionId: 'sub_otra' }
    ;(prisma.venueFeature.findMany as jest.Mock).mockImplementation(async (args: any) =>
      args?.where?.suspendedAt ? [suspendida, otra] : [],
    )
    updateMany().mockImplementation(async (args: any) => ({ count: args.where.id === 'vf1' ? 0 : 1 }))
    mockSubCancel.mockImplementation(async (sub: string) => ({ id: sub, status: 'canceled' }))
    ;(prisma.venueFeature.findUnique as jest.Mock).mockResolvedValueOnce({ stripeSubscriptionId: 'sub_vieja', active: true })
    casos().mockRejectedValueOnce(new Error('la base no contesta'))
    const logger = (await import('@/config/logger')).default

    await new SubscriptionCancellationJob().runNow()

    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('No se pudo abrir el caso de dinero'),
      expect.objectContaining({ venueFeatureId: 'vf1', subscriptionId: 'sub_vieja', error: 'la base no contesta' }),
    )
    // La otra fila sí se limpia y su negocio recibe el correo.
    expect(mockSubCancel).toHaveBeenCalledWith('sub_otra', expect.anything())
    expect(updateMany()).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: 'vf9' }) }))
    expect(mockCanceledEmail).toHaveBeenCalledTimes(1)
  })
})

describe('B4 · el correo de «tu suscripción se canceló» dice el plan con el nombre del editor', () => {
  const comoPlan = (code: 'PLAN_PRO', name: string) => ({ ...suspendida, feature: { id: 'f9', code, name } })
  const conPlan = () =>
    (prisma.venueFeature.findMany as jest.Mock).mockImplementation(async (args: any) =>
      args?.where?.suspendedAt ? [comoPlan('PLAN_PRO', 'Plan Avoqado Pro')] : [],
    )
  afterEach(() => mockVersionQueCobra.mockResolvedValue(null))

  it('con la v2 «Plus»: «Plan Avoqado Plus»', async () => {
    mockVersionQueCobra.mockResolvedValue({
      definition: { FREE: { displayName: 'Gratis' }, PRO: { displayName: 'Plus' }, PREMIUM: { displayName: 'Premium' } },
    })
    conPlan()
    await new SubscriptionCancellationJob().runNow()
    expect(mockCanceledEmail).toHaveBeenCalledWith('dueno@cafe.mx', expect.objectContaining({ featureName: 'Plan Avoqado Plus' }))
  })

  it('M6: el correo de «tu prueba terminó» de un plan también lleva «Plan Avoqado Plus»; sin versión, el de hoy', async () => {
    mockVersionQueCobra.mockResolvedValue({
      definition: { FREE: { displayName: 'Gratis' }, PRO: { displayName: 'Plus' }, PREMIUM: { displayName: 'Premium' } },
    })
    ;(prisma.venueFeature.findMany as jest.Mock).mockImplementation(async (args: any) =>
      args?.where?.stripeSubscriptionId === null
        ? [{ ...trialVencido, feature: { id: 'f8', code: 'PLAN_PRO', name: 'Plan Avoqado Pro' } }]
        : [],
    )
    await new SubscriptionCancellationJob().runNow()
    expect(mockTrialEmail).toHaveBeenCalledWith('dueno@cafe.mx', expect.objectContaining({ featureName: 'Plan Avoqado Plus' }))
    mockTrialEmail.mockClear()
    mockVersionQueCobra.mockResolvedValue(null)
    await new SubscriptionCancellationJob().runNow()
    expect(mockTrialEmail).toHaveBeenCalledWith('dueno@cafe.mx', expect.objectContaining({ featureName: 'Plan Avoqado Pro' }))
  })

  it('sin versión: el Feature.name de hoy; y una función que no es plan nunca cambia', async () => {
    conPlan()
    await new SubscriptionCancellationJob().runNow()
    expect(mockCanceledEmail).toHaveBeenCalledWith('dueno@cafe.mx', expect.objectContaining({ featureName: 'Plan Avoqado Pro' }))
    mockCanceledEmail.mockClear()
    mockVersionQueCobra.mockResolvedValue({
      definition: { FREE: { displayName: 'Gratis' }, PRO: { displayName: 'Plus' }, PREMIUM: { displayName: 'Premium' } },
    })
    ;(prisma.venueFeature.findMany as jest.Mock).mockImplementation(async (args: any) => (args?.where?.suspendedAt ? [suspendida] : []))
    await new SubscriptionCancellationJob().runNow()
    expect(mockCanceledEmail).toHaveBeenCalledWith('dueno@cafe.mx', expect.objectContaining({ featureName: 'Inventario' }))
  })
})
