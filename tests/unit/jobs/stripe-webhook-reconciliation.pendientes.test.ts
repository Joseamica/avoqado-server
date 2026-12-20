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
  STRIPE_WEBHOOK_LEASE_MS: 10 * 60 * 1000,
  replayStripeWebhookEvent: (...a: unknown[]) => mockReplay(...a),
}))
jest.mock('@/observability/jobContext', () => ({ scheduleJob: () => ({ start: jest.fn(), stop: jest.fn() }) }))

import { StripeWebhookReconciliationJob } from '@/jobs/stripe-webhook-reconciliation.job'

const pasada = () => (new StripeWebhookReconciliationJob() as unknown as { run(): Promise<void> }).run()

beforeEach(() => {
  mockReplay.mockReset().mockResolvedValue({ replayed: true })
  prismaMock.webhookEvent.findMany.mockResolvedValue([])
})

it('toma los avisos en curso (PENDING o RETRYING) sólo cuando venció su «tomado hasta», o sin plazo y de hace más de 10 min', async () => {
  const antes = Date.now()
  await pasada()
  type Clausula = { status: unknown; leaseUntil?: { lte: Date } | null; createdAt?: { lt: Date } }
  const or = (prismaMock.webhookEvent.findMany.mock.calls[0][0]!.where as { OR: Clausula[] }).OR
  const enCurso = { in: ['PENDING', 'RETRYING'] }
  const vencido = or.find(c => JSON.stringify(c.status) === JSON.stringify(enCurso) && c.leaseUntil && 'lte' in c.leaseUntil)
  expect(vencido).toBeDefined()
  expect(vencido!.leaseUntil!.lte.getTime()).toBeGreaterThanOrEqual(antes)
  const sinPlazo = or.find(c => JSON.stringify(c.status) === JSON.stringify(enCurso) && c.leaseUntil === null)
  expect(sinPlazo).toBeDefined()
  const corte = sinPlazo!.createdAt!.lt.getTime()
  expect(corte).toBeLessThanOrEqual(antes - 10 * 60 * 1000)
  expect(corte).toBeGreaterThan(antes - 11 * 60 * 1000)
  // Ya no hay una cláusula de RETRYING medida sólo por createdAt: eso tomaba un aviso que otra pasada estaba repitiendo.
  expect(or.find(c => c.status === 'RETRYING')).toBeUndefined()
})

it('un PENDING viejo que encuentra lo repite por el mismo camino que un FAILED', async () => {
  prismaMock.webhookEvent.findMany.mockResolvedValue([
    { id: 'we_1', stripeEventId: 'evt_1', eventType: 'invoice.payment_failed', retryCount: 0, venueId: null, errorMessage: null },
  ] as never)
  await pasada()
  expect(mockReplay).toHaveBeenCalledWith('we_1')
})
