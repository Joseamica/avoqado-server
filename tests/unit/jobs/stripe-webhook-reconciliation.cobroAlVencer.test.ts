/**
 * Planes libres E5: el conciliador de Stripe (cada 5 min) cobra los apuntes vencidos después de las compras híbridas. Con el
 * interruptor apagado no lee nada; un fallo de una parte no salta la otra. La lógica del cobro está en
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
jest.mock('@/services/stripe.webhook.service', () => ({ STRIPE_WEBHOOK_MAX_RETRIES: 5, replayStripeWebhookEvent: jest.fn() }))
jest.mock('@/observability/jobContext', () => ({ scheduleJob: () => ({ start: jest.fn(), stop: jest.fn() }) }))

import logger from '@/config/logger'
import { StripeWebhookReconciliationJob } from '@/jobs/stripe-webhook-reconciliation.job'

const pasada = () => (new StripeWebhookReconciliationJob() as unknown as { run(): Promise<void> }).run()

beforeEach(() => {
  mockListos = false
  prismaMock.webhookEvent.findMany.mockResolvedValue([])
  mockBatch.mockReset().mockResolvedValue(undefined)
  mockCobrar.mockReset().mockResolvedValue({ cobrando: 0, vencidos: 0, pospuestos: 0, fallidos: 0 })
})

it('con el interruptor apagado no cobra ni lee apuntes; las compras híbridas siguen como hoy', async () => {
  await pasada()
  expect(mockBatch).toHaveBeenCalledTimes(1)
  expect(mockCobrar).not.toHaveBeenCalled()
  expect(prismaMock.cobroAlVencer.findMany).not.toHaveBeenCalled()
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
