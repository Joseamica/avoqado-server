/**
 * Planes libres E9: `invoice.payment_failed` de la renovación de un plan v2 (su suscripción híbrida) manda el COBRO_FALLIDO con
 * «Pagar ahora». La compra híbrida sigue procesando la factura como hoy; el aviso va después. Que salga UNA vez aunque el aviso de
 * Stripe llegue dos veces lo prueba `avisosDelPlan.service.test.ts` (la fila única por negocio, tipo y día). Mocks como
 * `stripe.webhook.tarjetaDelPlan.test.ts`.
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
const mockHibrido = jest.fn()
jest.mock('@/services/launchCampaigns/hybridLifecycle.service', () => ({ handleHybridStripeEvent: (...a: unknown[]) => mockHibrido(...a) }))
const mockAvisar = jest.fn()
jest.mock('@/services/planesLibres/avisosDelPlan.service', () => ({ avisarRenovacionFallida: (...a: unknown[]) => mockAvisar(...a) }))

import prisma from '@/utils/prismaClient'
import { handleStripeWebhookEvent } from '@/services/stripe.webhook.service'

const fallida = (billing_reason: string) =>
  ({
    id: 'evt_fallo',
    type: 'invoice.payment_failed',
    data: { object: { id: 'in_1', billing_reason, parent: { subscription_details: { subscription: 'sub_v2' } } } },
  }) as never

beforeEach(() => {
  ;(prisma.webhookEvent.create as jest.Mock).mockResolvedValue({ id: 'whe_1' })
  ;(prisma.webhookEvent.update as jest.Mock).mockResolvedValue({})
  ;(prisma.venue.findUnique as jest.Mock).mockResolvedValue(null)
  mockHibrido.mockReset().mockResolvedValue(true)
  mockAvisar.mockReset().mockResolvedValue(true)
})

it('la renovación fallida de una suscripción híbrida: la compra la procesa y después sale el aviso', async () => {
  await handleStripeWebhookEvent(fallida('subscription_cycle'))
  expect(mockHibrido).toHaveBeenCalled()
  expect(mockAvisar).toHaveBeenCalledWith('sub_v2')
  expect(mockHibrido.mock.invocationCallOrder[0]).toBeLessThan(mockAvisar.mock.invocationCallOrder[0])
})

it('una factura que no es de renovación (el primer cobro, un cambio de plan) no manda este aviso', async () => {
  await handleStripeWebhookEvent(fallida('subscription_create'))
  await handleStripeWebhookEvent(fallida('subscription_update'))
  expect(mockAvisar).not.toHaveBeenCalled()
})

it('si el aviso no se puede decidir (lectura incompleta del plan), el evento falla (queda FAILED para el job de conciliación)', async () => {
  mockAvisar.mockRejectedValue(new Error('No pudimos leer completo el plan'))
  await expect(handleStripeWebhookEvent(fallida('subscription_cycle'))).rejects.toThrow('No pudimos leer completo el plan')
})
