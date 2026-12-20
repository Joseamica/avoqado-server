/**
 * hz:e5b93316:D4 · El conciliador de avisos de Stripe también repite los que se quedaron a medias (PENDING).
 *
 * Si el proceso muere mientras procesa un aviso (o no alcanza a marcarlo FAILED), la fila se queda PENDING. Antes el conciliador
 * sólo repetía FAILED y RETRYING, y el reenvío de Stripe choca con la llave (P2002) y se salta: el aviso se perdía.
 */
import { prismaMock } from '@tests/__helpers__/setup'

jest.mock('@/services/launchCampaigns/hybridLifecycle.service', () => ({ reconcileHybridBatch: jest.fn() }))
jest.mock('@/services/planesLibres/cobroAlVencer/cobrar.service', () => ({
  cobrarApuntesVencidos: jest.fn().mockResolvedValue({ cobrando: 0, vencidos: 0, pospuestos: 0, fallidos: 0 }),
}))
const mockReplay = jest.fn()
jest.mock('@/services/stripe.webhook.service', () => ({
  STRIPE_WEBHOOK_MAX_RETRIES: 5,
  replayStripeWebhookEvent: (...a: unknown[]) => mockReplay(...a),
}))
jest.mock('@/observability/jobContext', () => ({ scheduleJob: () => ({ start: jest.fn(), stop: jest.fn() }) }))

import { StripeWebhookReconciliationJob } from '@/jobs/stripe-webhook-reconciliation.job'

const pasada = () => (new StripeWebhookReconciliationJob() as unknown as { run(): Promise<void> }).run()

beforeEach(() => {
  mockReplay.mockReset().mockResolvedValue({ replayed: true })
  prismaMock.webhookEvent.findMany.mockResolvedValue([])
})

it('busca también los PENDING de hace más de 10 minutos, y no los recién llegados', async () => {
  const antes = Date.now()
  await pasada()
  const where = prismaMock.webhookEvent.findMany.mock.calls[0][0]!.where as { OR: Array<{ status: string; createdAt?: { lt: Date } }> }
  const pendiente = where.OR.find(c => c.status === 'PENDING')
  expect(pendiente).toBeDefined()
  const corte = pendiente!.createdAt!.lt.getTime()
  expect(corte).toBeLessThanOrEqual(antes - 10 * 60 * 1000)
  expect(corte).toBeGreaterThan(antes - 11 * 60 * 1000)
})

it('un PENDING viejo que encuentra lo repite por el mismo camino que un FAILED', async () => {
  prismaMock.webhookEvent.findMany.mockResolvedValue([
    { id: 'we_1', stripeEventId: 'evt_1', eventType: 'invoice.payment_failed', retryCount: 0, venueId: null, errorMessage: null },
  ] as never)
  await pasada()
  expect(mockReplay).toHaveBeenCalledWith('we_1')
})

it('Codex r2 · una pasada que empieza mientras la anterior sigue repitiendo no toma los mismos avisos', async () => {
  const fila = { id: 'we_1', stripeEventId: 'evt_1', eventType: 'invoice.payment_failed', retryCount: 0, venueId: null, errorMessage: null }
  prismaMock.webhookEvent.findMany.mockResolvedValue([fila] as never)
  let terminar!: () => void
  mockReplay.mockImplementationOnce(() => new Promise(r => (terminar = () => r({ replayed: true }))))
  const job = new StripeWebhookReconciliationJob() as unknown as { run(): Promise<void> }

  const primera = job.run()
  await new Promise(r => setImmediate(r)) // la primera ya está procesando we_1 (lo marcó «en curso»)
  await job.run() // el reloj dispara la siguiente: la fila sigue RETRYING y se ve «vieja» por su createdAt
  terminar()
  await primera

  expect(mockReplay).toHaveBeenCalledTimes(1)
})
