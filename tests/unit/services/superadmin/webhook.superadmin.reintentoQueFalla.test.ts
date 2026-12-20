/**
 * hz:e5b93316:D4 (Codex r4 H1) · El botón «Reintentar» del SUPERADMIN no pisa a quien tiene el aviso.
 *
 * Si la repetición falla, quien la procesó ya dejó la fila FAILED y soltó su «tomado hasta». Antes el SUPERADMIN además escribía
 * FAILED a ciegas: si en ese momento el conciliador ya la había vuelto a tomar (RETRYING), la dejaba libre para un tercer ejecutor.
 */
import { prismaMock } from '@tests/__helpers__/setup'

const mockReplay = jest.fn()
jest.mock('@/services/stripe.webhook.service', () => ({ replayStripeWebhookEvent: (...a: unknown[]) => mockReplay(...a) }))

import { retryWebhookEvent } from '@/services/superadmin/webhook.superadmin.service'

beforeEach(() => {
  mockReplay.mockReset()
  prismaMock.webhookEvent.findUnique.mockResolvedValue({
    id: 'we_1',
    stripeEventId: 'evt_1',
    eventType: 'invoice.paid',
    status: 'FAILED',
    retryCount: 1,
  } as never)
})

it('si la repetición falla, avisa el error y no vuelve a escribir la fila', async () => {
  mockReplay.mockRejectedValue(new Error('handler blew up'))
  await expect(retryWebhookEvent('we_1')).rejects.toThrow('Retry failed: handler blew up')
  expect(prismaMock.webhookEvent.update).not.toHaveBeenCalled()
  expect(prismaMock.webhookEvent.updateMany).not.toHaveBeenCalled()
})

it('si otro lo tiene tomado, lo dice sin tocar la fila', async () => {
  mockReplay.mockResolvedValue({ replayed: false, reason: 'CLAIMED_ELSEWHERE' })
  await expect(retryWebhookEvent('we_1')).resolves.toEqual({
    success: false,
    message: 'Otro proceso ya lo está reintentando. Revisa su estado en un momento.',
  })
  expect(prismaMock.webhookEvent.update).not.toHaveBeenCalled()
})

it('si la repetición sale bien, lo dice', async () => {
  mockReplay.mockResolvedValue({ replayed: true })
  await expect(retryWebhookEvent('we_1')).resolves.toEqual({ success: true, message: 'Webhook event reprocessed successfully' })
})
