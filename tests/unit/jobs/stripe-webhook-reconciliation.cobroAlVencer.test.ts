/**
 * Planes libres E5: el conciliador de Stripe (cada 5 min) cobra los apuntes vencidos después de las compras híbridas, con el
 * interruptor prendido o apagado (ola r6, D); un fallo de una parte no salta la otra. La lógica del cobro está en
 * `tests/unit/services/planesLibres/cobrar.service.test.ts`.
 */
import { prismaMock } from '@tests/__helpers__/setup'

let mockListos = false
jest.mock('@/services/billing/planesLibresListos', () => ({
  ...jest.requireActual('@/services/billing/planesLibresListos'),
  get PLANES_LIBRES_LISTOS() {
    return mockListos
  },
}))
const mockBatch = jest.fn()
jest.mock('@/services/launchCampaigns/hybridLifecycle.service', () => ({ reconcileHybridBatch: (...a: unknown[]) => mockBatch(...a) }))
const mockCobrar = jest.fn()
jest.mock('@/services/planesLibres/cobroAlVencer/cobrar.service', () => ({ cobrarApuntesVencidos: (...a: unknown[]) => mockCobrar(...a) }))
jest.mock('@/services/stripe.webhook.service', () => ({
  STRIPE_WEBHOOK_MAX_RETRIES: 5,
  STRIPE_WEBHOOK_LEASE_MS: 10 * 60 * 1000,
  replayStripeWebhookEvent: jest.fn(),
}))
jest.mock('@/observability/jobContext', () => ({ scheduleJob: () => ({ start: jest.fn(), stop: jest.fn() }) }))

import logger from '@/config/logger'
import { StripeWebhookReconciliationJob } from '@/jobs/stripe-webhook-reconciliation.job'

const pasada = () => (new StripeWebhookReconciliationJob() as unknown as { run(): Promise<void> }).run()

beforeEach(() => {
  mockListos = false
  prismaMock.webhookEvent.findMany.mockResolvedValue([])
  prismaMock.webhookEvent.updateMany.mockResolvedValue({ count: 0 })
  mockBatch.mockReset().mockResolvedValue(undefined)
  mockCobrar.mockReset().mockResolvedValue({ cobrando: 0, vencidos: 0, pospuestos: 0, fallidos: 0 })
})

// Ola r6 (D, coherencia b1 r4 #9, R36): apagar el interruptor no detiene una tarjeta que la dueña ya autorizó. Sin apuntes, la pasada
// es una lectura acotada (`cobrar.service.test.ts`) y sin log: lo demás, como develop.
it('(ola r6, D) con el interruptor apagado también cobra los apuntes vencidos, después de las compras híbridas', async () => {
  await pasada()
  expect(mockBatch).toHaveBeenCalledTimes(1)
  expect(mockCobrar).toHaveBeenCalledWith(expect.any(Date))
  expect(mockCobrar.mock.invocationCallOrder[0]).toBeGreaterThan(mockBatch.mock.invocationCallOrder[0])
})

it('(ola r6, D) apagado y sin apuntes: la pasada no deja log nuevo', async () => {
  await pasada()
  expect(logger.info).not.toHaveBeenCalledWith('🪝 [Stripe recon] Cobros al vencer', expect.anything())
  expect(logger.error).not.toHaveBeenCalled()
})

it('prendido, cobra después de conciliar las compras híbridas', async () => {
  mockListos = true
  await pasada()
  expect(mockCobrar).toHaveBeenCalledWith(expect.any(Date))
  expect(mockCobrar.mock.invocationCallOrder[0]).toBeGreaterThan(mockBatch.mock.invocationCallOrder[0])
})

it('un fallo de las compras híbridas no salta el cobro, ni un fallo del cobro tumba la pasada', async () => {
  mockListos = true
  mockBatch.mockRejectedValue(new Error('base caída'))
  mockCobrar.mockRejectedValue(new Error('base caída'))
  await expect(pasada()).resolves.toBeUndefined()
  expect(mockCobrar).toHaveBeenCalledTimes(1)
})

it('E6: una pasada que sólo dejó apuntes en FALLO también queda en el log', async () => {
  mockListos = true
  mockCobrar.mockResolvedValue({ cobrando: 0, vencidos: 0, pospuestos: 0, fallidos: 1 })
  await pasada()
  expect(logger.info).toHaveBeenCalledWith('🪝 [Stripe recon] Cobros al vencer', expect.objectContaining({ fallidos: 1 }))
})
