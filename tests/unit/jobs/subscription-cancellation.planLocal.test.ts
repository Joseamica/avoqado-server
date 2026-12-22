/**
 * Codex b1d r5 #1: la prueba CLÁSICA (sólo en la base, sin Stripe) que vence mientras un plan local o híbrido sigue vivo. Sólo en un
 * negocio con contratos nuevos (`Venue.conContratosNuevos`), y desde la ola 6 (Codex b1d r6 #1, #2) en UNA transacción: los candados del
 * plan, un reloj leído después de tomarlos, el CAS que la apaga con ese reloj y `Venue.planTier` con ese mismo reloj. Si la transacción
 * falla no se apaga nada (la siguiente pasada lo repite). Si lo que vence es un PLAN y después manda uno LOCAL o HIBRIDO, no manda «Tu
 * prueba terminó» (el acceso sigue); con NINGUNO o CLASICO, el correo de hoy, después del commit. Un negocio sólo clásico queda igual que
 * hoy. Contra Postgres: `tests/integration/planesLibres/pruebaClasica.integration.test.ts`.
 */
jest.mock('stripe', () => jest.fn().mockImplementation(() => ({ subscriptions: { retrieve: jest.fn(), cancel: jest.fn() } })))
jest.mock('@/config/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }))
const mockTrialEmail = jest.fn().mockResolvedValue(true)
jest.mock('@/services/email.service', () => ({
  __esModule: true,
  default: { sendTrialExpiredEmail: (...a: unknown[]) => mockTrialEmail(...a), sendSubscriptionCanceledEmail: jest.fn() },
}))
jest.mock('@/observability/jobContext', () => ({ scheduleJob: jest.fn() }))
const mockAnular = jest.fn().mockResolvedValue(undefined)
jest.mock('@/services/stripe.service', () => ({
  __esModule: true,
  estadoDeLaSuscripcion: jest.fn().mockResolvedValue('unpaid'),
  anularLoQueQuedoSinPagar: (...a: unknown[]) => mockAnular(...a),
}))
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
/** Tomar los candados tarda (otro escritor los tenía): el reloj del negocio se lee DESPUÉS, nunca el del arranque del job. */
let tomadosEn = 0
const mockCandados = jest.fn()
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
  mockCandados.mockImplementation(async () => {
    await new Promise(r => setTimeout(r, 5))
    tomadosEn = Date.now()
    return true
  })
})

describe('Codex b1d r5 #1 · la prueba clásica que vence con un plan local vivo', () => {
  it.each(['LOCAL', 'HIBRIDO'])(
    'un PLAN con contratos nuevos y después manda %s: en UNA transacción candados → reloj → CAS → tier con ese reloj, y NO manda «Tu prueba terminó» (Codex b1d r6 #1, #2)',
    async fuente => {
      conLaPrueba(pruebaVencida())
      mockSincronizar.mockResolvedValue({ fuente })

      await correr()

      expect(prisma.$transaction).toHaveBeenCalledTimes(1)
      expect(mockCandados).toHaveBeenCalledWith(prisma, 'v1', { esperar: true })
      // Primero los candados, luego el CAS y luego el tier, todo dentro de la transacción.
      const enLaTx = (prisma.$transaction as jest.Mock).mock.invocationCallOrder[0]
      expect(enLaTx).toBeLessThan(mockCandados.mock.invocationCallOrder[0])
      expect(mockCandados.mock.invocationCallOrder[0]).toBeLessThan(updateMany().mock.invocationCallOrder[0])
      expect(updateMany().mock.invocationCallOrder[0]).toBeLessThan(mockSincronizar.mock.invocationCallOrder[0])
      // El reloj del CAS y del tier es UNO, leído después de tomar los candados (no el del arranque del job).
      const reloj: Date = updateMany().mock.calls[0][0].where.endDate.lt
      expect(reloj.getTime()).toBeGreaterThanOrEqual(tomadosEn)
      expect(mockSincronizar).toHaveBeenCalledWith(prisma, 'v1', reloj)
      expect(mockTrialEmail).not.toHaveBeenCalled()
    },
  )

  it('si la transacción del tier falla, ni correo ni nada fuera de ella: el CAS iba adentro (la siguiente pasada lo repite) (Codex b1d r6 #1)', async () => {
    conLaPrueba(pruebaVencida())
    mockSincronizar.mockRejectedValueOnce(new Error('se cayó la conexión'))

    await correr()

    const enLaTx = (prisma.$transaction as jest.Mock).mock.invocationCallOrder[0]
    expect(updateMany()).toHaveBeenCalledTimes(1)
    expect(updateMany().mock.invocationCallOrder[0]).toBeGreaterThan(enLaTx)
    expect(mockTrialEmail).not.toHaveBeenCalled()
  })

  it.each(['NINGUNO', 'CLASICO'])('un PLAN con contratos nuevos y después %s: sincroniza y manda el correo de hoy', async fuente => {
    conLaPrueba(pruebaVencida())
    mockSincronizar.mockResolvedValue({ fuente })

    await correr()

    expect(mockSincronizar).toHaveBeenCalledTimes(1)
    expect(mockTrialEmail).toHaveBeenCalledWith('dueno@cafe.mx', expect.objectContaining({ venueName: 'Cafe' }))
  })

  it('un negocio sólo clásico (sin contratos nuevos): ni candados ni tier, y el correo sale; el apagado lleva su marca (D3)', async () => {
    conLaPrueba(pruebaVencida({ conContratosNuevos: false }))

    await correr()

    // hz:e0fc2249:D3: la prueba de un PLAN se apaga junto con la marca «falta revisar el equipo», en una transacción.
    expect(prisma.$transaction).toHaveBeenCalledTimes(1)
    expect(prisma.venue.update).toHaveBeenCalledWith({ where: { id: 'v1' }, data: { revisarEquipoDesde: expect.any(Date) } })
    expect(updateMany()).toHaveBeenCalledTimes(1)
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

// Ola 15 (Codex b1d r15 #1): la prueba terminó dentro de la gracia de un plan local y el barrido ya lo cortó (su «Tu negocio pasó a
// Gratis» ya anunció la pérdida). Tras el corte el contrato tiene `endedAt` y el lector ya no lo ve: se mira el aviso del corte.
describe('ola 15 · el correo de prueba terminada no repite el «pasó a Gratis»', () => {
  const avisoDelCorte = () => prisma.avisoDelPlan.findFirst as jest.Mock

  it('un PASO_A_GRATIS registrado desde el fin de la prueba: se apaga y se sincroniza, pero sin «Tu prueba terminó»', async () => {
    conLaPrueba(pruebaVencida())
    mockSincronizar.mockResolvedValue({ fuente: 'NINGUNO' })
    avisoDelCorte().mockResolvedValue({ id: 'caviso' })

    await correr()

    expect(updateMany()).toHaveBeenCalledTimes(1)
    expect(mockSincronizar).toHaveBeenCalledTimes(1)
    // Dentro de la transacción, bajo los candados y después del CAS y del tier.
    expect(avisoDelCorte().mock.invocationCallOrder[0]).toBeGreaterThan(mockSincronizar.mock.invocationCallOrder[0])
    // Sólo un aviso que salió o va a salir (r16 #2): uno FALLIDO o DESCARTADO no anunció nada.
    expect(avisoDelCorte()).toHaveBeenCalledWith({
      where: {
        venueId: 'v1',
        tipo: 'PASO_A_GRATIS',
        estado: { in: ['PENDIENTE', 'ENVIADO'] },
        createdAt: { gte: new Date('2026-12-10T00:00:00Z') },
      },
      select: { id: true },
    })
    expect(mockTrialEmail).not.toHaveBeenCalled()
  })

  it('sin ese aviso (una prueba sola, o un corte anterior a su fin): el correo de hoy', async () => {
    conLaPrueba(pruebaVencida())
    mockSincronizar.mockResolvedValue({ fuente: 'NINGUNO' })
    avisoDelCorte().mockResolvedValue(null)

    await correr()

    expect(avisoDelCorte()).toHaveBeenCalledTimes(1)
    expect(mockTrialEmail).toHaveBeenCalledTimes(1)
  })

  it('la prueba de una función que NO es plan no lo mira: el correo sale como hoy', async () => {
    conLaPrueba(pruebaVencida({ code: 'LOYALTY_PROGRAM' }))
    mockSincronizar.mockResolvedValue({ fuente: 'NINGUNO' })
    avisoDelCorte().mockResolvedValue({ id: 'caviso' })

    await correr()

    expect(avisoDelCorte()).not.toHaveBeenCalled()
    expect(mockTrialEmail).toHaveBeenCalledTimes(1)
  })

  it('un negocio sólo clásico no lo mira: igual que hoy', async () => {
    conLaPrueba(pruebaVencida({ conContratosNuevos: false }))
    avisoDelCorte().mockResolvedValue({ id: 'caviso' })

    await correr()

    expect(avisoDelCorte()).not.toHaveBeenCalled()
    expect(mockTrialEmail).toHaveBeenCalledTimes(1)
  })
})
