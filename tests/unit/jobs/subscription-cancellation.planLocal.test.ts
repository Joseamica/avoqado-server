/**
 * Codex b1d r5 #1: la prueba CLÁSICA (sólo en la base, sin Stripe) que vence mientras un plan local o híbrido sigue vivo. El job la apaga
 * como siempre (CAS) y, sólo en un negocio con contratos nuevos (`Venue.conContratosNuevos`), recalcula `Venue.planTier` bajo los
 * candados del plan con el mismo `now`. Si lo que vence es un PLAN y después manda uno LOCAL o HIBRIDO, no manda «Tu prueba terminó»
 * (el acceso sigue); con NINGUNO o CLASICO, el correo de hoy. Un negocio sólo clásico queda igual que hoy. Contra Postgres:
 * `tests/integration/planesLibres/pruebaClasica.integration.test.ts`.
 */
jest.mock('stripe', () => jest.fn().mockImplementation(() => ({ subscriptions: { retrieve: jest.fn(), cancel: jest.fn() } })))
jest.mock('@/config/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }))
const mockTrialEmail = jest.fn().mockResolvedValue(true)
jest.mock('@/services/email.service', () => ({
  __esModule: true,
  default: { sendTrialExpiredEmail: (...a: unknown[]) => mockTrialEmail(...a), sendSubscriptionCanceledEmail: jest.fn() },
}))
jest.mock('@/observability/jobContext', () => ({ scheduleJob: jest.fn() }))
jest.mock('@/services/stripe.service', () => ({ __esModule: true, estadoDeLaSuscripcion: jest.fn().mockResolvedValue('unpaid') }))
jest.mock('@/services/access/planNotification.service', () => ({
  resolvePlanNotificationTarget: jest.fn().mockResolvedValue({ email: 'dueno@cafe.mx', locale: 'es' }),
}))
jest.mock('@/services/billing/planOffer', () => ({
  ...jest.requireActual('@/services/billing/planOffer'),
  versionQueCobra: jest.fn().mockResolvedValue(null),
}))
const mockSincronizar = jest.fn()
jest.mock('@/services/planesLibres/contratoLocal.service', () => ({
  sincronizarTierDelNegocio: (...a: unknown[]) => mockSincronizar(...a),
}))
const mockCandados = jest.fn().mockResolvedValue(true)
jest.mock('@/services/planesLibres/planQueManda', () => ({
  tomarCandadosDelPlan: (...a: unknown[]) => mockCandados(...a),
  TIMEOUT_CON_ESPERA_DEL_CANDADO_MS: 30_000,
}))

import prisma from '@/utils/prismaClient'
import { SubscriptionCancellationJob } from '@/jobs/subscription-cancellation.job'

const pruebaVencida = (o: { code?: string; conContratosNuevos?: boolean } = {}) => ({
  id: 'vf2',
  venueId: 'v1',
  stripeSubscriptionId: null,
  active: true,
  endDate: new Date('2026-12-10T00:00:00Z'),
  feature: { id: 'f2', code: o.code ?? 'PLAN_PRO', name: 'Plan Avoqado Pro' },
  venue: { id: 'v1', name: 'Cafe', conContratosNuevos: o.conContratosNuevos ?? true, organization: { id: 'o1', email: 'o@b.c' } },
})
const conLaPrueba = (fila: ReturnType<typeof pruebaVencida>) =>
  (prisma.venueFeature.findMany as jest.Mock).mockImplementation(async (args: any) =>
    args?.where?.stripeSubscriptionId === null ? [fila] : [],
  )
const updateMany = () => prisma.venueFeature.updateMany as jest.Mock
const correr = () => new SubscriptionCancellationJob().runNow()

beforeEach(() => {
  jest.clearAllMocks()
  updateMany().mockResolvedValue({ count: 1 })
  mockSincronizar.mockResolvedValue({ fuente: 'LOCAL' })
})

describe('Codex b1d r5 #1 · la prueba clásica que vence con un plan local vivo', () => {
  it.each(['LOCAL', 'HIBRIDO'])(
    'un PLAN con contratos nuevos y después manda %s: apaga la fila, sincroniza el tier bajo los candados con el mismo `now` y NO manda «Tu prueba terminó»',
    async fuente => {
      conLaPrueba(pruebaVencida())
      mockSincronizar.mockResolvedValue({ fuente })

      await correr()

      const now = updateMany().mock.calls[0][0].where.endDate.lt
      expect(mockCandados).toHaveBeenCalledWith(prisma, 'v1', { esperar: true })
      expect(mockSincronizar).toHaveBeenCalledWith(prisma, 'v1', now)
      // Primero el CAS, luego los candados y luego el tier.
      expect(updateMany().mock.invocationCallOrder[0]).toBeLessThan(mockCandados.mock.invocationCallOrder[0])
      expect(mockCandados.mock.invocationCallOrder[0]).toBeLessThan(mockSincronizar.mock.invocationCallOrder[0])
      expect(mockTrialEmail).not.toHaveBeenCalled()
    },
  )

  it.each(['NINGUNO', 'CLASICO'])('un PLAN con contratos nuevos y después %s: sincroniza y manda el correo de hoy', async fuente => {
    conLaPrueba(pruebaVencida())
    mockSincronizar.mockResolvedValue({ fuente })

    await correr()

    expect(mockSincronizar).toHaveBeenCalledTimes(1)
    expect(mockTrialEmail).toHaveBeenCalledWith('dueno@cafe.mx', expect.objectContaining({ venueName: 'Cafe' }))
  })

  it('un negocio sólo clásico (sin contratos nuevos): igual que hoy, ni candados ni tier, y el correo sale', async () => {
    conLaPrueba(pruebaVencida({ conContratosNuevos: false }))

    await correr()

    expect(prisma.$transaction).not.toHaveBeenCalled()
    expect(mockCandados).not.toHaveBeenCalled()
    expect(mockSincronizar).not.toHaveBeenCalled()
    expect(mockTrialEmail).toHaveBeenCalledTimes(1)
  })

  it('la prueba de una función que NO es plan, aunque mande un local: sincroniza y el correo sale como hoy', async () => {
    conLaPrueba(pruebaVencida({ code: 'LOYALTY_PROGRAM' }))

    await correr()

    expect(mockSincronizar).toHaveBeenCalledTimes(1)
    expect(mockTrialEmail).toHaveBeenCalledTimes(1)
  })

  it('si el CAS no la encontró (se compró mientras tanto): ni tier ni correo', async () => {
    conLaPrueba(pruebaVencida())
    updateMany().mockResolvedValue({ count: 0 })

    await correr()

    expect(mockSincronizar).not.toHaveBeenCalled()
    expect(mockTrialEmail).not.toHaveBeenCalled()
  })
})
