/**
 * Planes libres E4: `setup_intent.succeeded` aplica la tarjeta guardada para el día que vence el plan (la dueña cerró la pestaña antes
 * de confirmar). Sólo los SetupIntents de `kind: 'COBRO_AL_VENCER'`; los del alta siguen sin tocarse. Mocks como
 * `stripe.webhook.replay.test.ts`.
 */
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    webhookEvent: { create: jest.fn(), update: jest.fn(), findUnique: jest.fn() },
    venue: { findUnique: jest.fn() },
    venueFeature: { findFirst: jest.fn(), updateMany: jest.fn() },
  },
}))
jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}))
jest.mock('@/services/email.service', () => ({ __esModule: true, default: {} }))
jest.mock('@/services/access/planNotification.service', () => ({ resolvePlanNotificationTarget: jest.fn() }))
jest.mock('@/services/dashboard/notification.dashboard.service', () => ({ createNotification: jest.fn() }))
jest.mock('@/services/stripe.service', () => ({}))
jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { emitToVenue: jest.fn() } }))
jest.mock('@/services/dashboard/token-budget.service', () => ({ tokenBudgetService: {} }))
jest.mock('@/services/dashboard/creditPack.public.service', () => ({ fulfillPurchase: jest.fn() }))
jest.mock('@/services/dashboard/seatReconciliation.service', () => ({ executeSeatReconciliation: jest.fn() }))
jest.mock('@/services/launchCampaigns/hybridLifecycle.service', () => ({ handleHybridStripeEvent: jest.fn().mockResolvedValue(false) }))
const mockAplicar = jest.fn()
jest.mock('@/services/planesLibres/cobroAlVencer/tarjeta.service', () => ({ aplicarTarjeta: (...a: unknown[]) => mockAplicar(...a) }))

import prisma from '@/utils/prismaClient'
import { handleStripeWebhookEvent } from '@/services/stripe.webhook.service'

const evento = (metadata: Record<string, string>) =>
  ({ id: 'evt_si', type: 'setup_intent.succeeded', data: { object: { id: 'seti_1', metadata } } }) as never

beforeEach(() => {
  ;(prisma.webhookEvent.create as jest.Mock).mockResolvedValue({ id: 'whe_1' })
  ;(prisma.webhookEvent.update as jest.Mock).mockResolvedValue({})
  ;(prisma.venue.findUnique as jest.Mock).mockResolvedValue(null)
  mockAplicar.mockReset().mockResolvedValue({ aplicada: true })
})

it('un SetupIntent de COBRO_AL_VENCER aplica la tarjeta', async () => {
  await handleStripeWebhookEvent(evento({ kind: 'COBRO_AL_VENCER', venueId: 'cven1' }))
  expect(mockAplicar).toHaveBeenCalledWith('seti_1')
})

it('el SetupIntent del alta no toca los apuntes', async () => {
  await handleStripeWebhookEvent(evento({ venueId: 'cven1', purpose: 'plan_pro_onboarding' }))
  expect(mockAplicar).not.toHaveBeenCalled()
})

it('si aplicar falla, el evento falla (Stripe lo reintenta)', async () => {
  mockAplicar.mockRejectedValue(new Error('base caída'))
  await expect(handleStripeWebhookEvent(evento({ kind: 'COBRO_AL_VENCER', venueId: 'cven1' }))).rejects.toThrow('base caída')
})
