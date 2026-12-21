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

// Reloj fijo: la prueba y la pasada leen Date.now() en instantes distintos; sin esto, comparar contra «antes» falla si cae 1 ms de por medio.
let reloj: jest.SpyInstance<number, []>
beforeEach(() => {
  reloj = jest.spyOn(Date, 'now').mockReturnValue(Date.now())
  mockReplay.mockReset().mockResolvedValue({ replayed: true })
  prismaMock.webhookEvent.findMany.mockResolvedValue([])
  prismaMock.webhookEvent.updateMany.mockResolvedValue({ count: 0 })
})

afterEach(() => reloj.mockRestore())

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

describe('Codex r4 H3 y r5 H1 · un intento que murió cuando el conciliador ya no lo repite vuelve a FAILED', () => {
  type Clausula = Record<string, unknown>
  const llamada = () =>
    prismaMock.webhookEvent.updateMany.mock.calls[0][0] as { where: { status: string; AND: { OR: Clausula[] }[] }; data: Clausula }

  it('RETRYING con el plazo vencido y agotado (5 intentos o más de 7 días) pasa a FAILED: el botón «Reintentar» vuelve a salir', async () => {
    prismaMock.webhookEvent.updateMany.mockResolvedValue({ count: 1 })
    const antes = Date.now()
    await pasada()
    const { where, data } = llamada()
    expect(where.status).toBe('RETRYING')
    const [plazo, agotado] = where.AND.map(c => c.OR)
    expect(plazo).toEqual(
      expect.arrayContaining([{ leaseUntil: { lte: expect.any(Date) } }, { leaseUntil: null, createdAt: { lt: expect.any(Date) } }]),
    )
    expect(agotado).toEqual(expect.arrayContaining([{ retryCount: { gte: 5 } }, { createdAt: { lt: expect.any(Date) } }]))
    const sieteDias = (agotado.find(c => 'createdAt' in c) as { createdAt: { lt: Date } }).createdAt.lt.getTime()
    expect(sieteDias).toBeLessThanOrEqual(antes - 7 * 24 * 60 * 60 * 1000)
    expect(data).toEqual({ status: 'FAILED', leaseUntil: null })
  })

  it('si esa escritura falla, la pasada sigue repitiendo los demás', async () => {
    prismaMock.webhookEvent.updateMany.mockRejectedValue(new Error('db blip'))
    prismaMock.webhookEvent.findMany.mockResolvedValue([
      { id: 'we_2', stripeEventId: 'evt_2', eventType: 'invoice.paid', retryCount: 0, venueId: null, errorMessage: null },
    ] as never)
    await expect(pasada()).resolves.toBeUndefined()
    expect(mockReplay).toHaveBeenCalledWith('we_2')
  })
})
