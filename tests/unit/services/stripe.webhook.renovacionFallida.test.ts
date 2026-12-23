/**
 * Planes libres E9: `invoice.payment_failed` de la renovación de un plan v2 (su suscripción híbrida) manda el COBRO_FALLIDO con
 * «Ver mi plan». La compra híbrida sigue procesando la factura como hoy; el aviso va después. Que salga UNA vez aunque el aviso de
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

/** El inicio del ciclo que no se pudo cobrar (su renglón de la suscripción). */
const CICLO = 1_798_000_000
const renglon = (o: Record<string, unknown> = {}) => ({
  parent: { subscription_item_details: { subscription_item: 'si_1', proration: false } },
  period: { start: CICLO, end: CICLO + 30 * 86_400 },
  quantity: 1,
  amount: 58_000,
  ...o,
})
const fallida = (billing_reason: string, lines: unknown = { data: [renglon()], has_more: false }) =>
  ({
    id: 'evt_fallo',
    type: 'invoice.payment_failed',
    data: { object: { id: 'in_1', billing_reason, parent: { subscription_details: { subscription: 'sub_v2' } }, lines } },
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
  // Ola r7 (ronda 1, B): con el ciclo de ESA factura, para que el aviso sólo salga por la renovación que la obligación espera.
  expect(mockAvisar).toHaveBeenCalledWith('sub_v2', expect.any(Date), new Date(CICLO * 1000))
  expect(mockHibrido.mock.invocationCallOrder[0]).toBeLessThan(mockAvisar.mock.invocationCallOrder[0])
})

it('ola r7 (ronda 1, B): sin la evidencia del ciclo que exigen la entrega y el conciliador, no manda el aviso', async () => {
  for (const lines of [
    { data: [renglon(), renglon({ parent: { subscription_item_details: { subscription_item: 'si_2', proration: true } } })] },
    { data: [renglon(), renglon({ period: { start: CICLO - 86_400, end: CICLO + 29 * 86_400 } })] },
    { data: [renglon({ quantity: 2 })] },
    { data: [renglon()], has_more: true },
    { data: [] },
    null,
  ])
    await handleStripeWebhookEvent(fallida('subscription_cycle', lines))
  expect(mockHibrido).toHaveBeenCalledTimes(6)
  expect(mockAvisar).not.toHaveBeenCalled()
})

it('ola r7 (ronda 1, B): un aviso con la forma vieja del endpoint de planes (2020-03-02) lleva el mismo ciclo', async () => {
  const vieja = {
    subscription_item: 'si_1',
    proration: false,
    period: { start: CICLO, end: CICLO + 30 * 86_400 },
    quantity: 1,
    amount: 58_000,
  }
  await handleStripeWebhookEvent(fallida('subscription_cycle', { data: [vieja], has_more: false }))
  expect(mockAvisar).toHaveBeenCalledWith('sub_v2', expect.any(Date), new Date(CICLO * 1000))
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

it('🔴 ola r12 (A, Codex r10 #1): la renovación fallida de una suscripción CLÁSICA no consulta lo v2; un fallo ahí no la repite', async () => {
  mockHibrido.mockResolvedValue(false) // la compra híbrida no la conoce: la procesa el camino clásico
  mockAvisar.mockRejectedValue(new Error('la consulta v2 falló'))
  ;(prisma.venueFeature.findFirst as jest.Mock).mockResolvedValue(null)
  await expect(handleStripeWebhookEvent(fallida('subscription_cycle'))).resolves.toBeUndefined()
  expect(mockAvisar).not.toHaveBeenCalled()
  expect(prisma.webhookEvent.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'SUCCESS' }) }))
})

/** Ola r13 (A): la forma del endpoint de planes (2020-03-02): sin `parent`, con `subscription` y la foto de su metadata. */
const fallidaVieja = (metadata: Record<string, string> | null) =>
  ({
    id: 'evt_fallo_viejo',
    type: 'invoice.payment_failed',
    data: {
      object: {
        id: 'in_2',
        billing_reason: 'subscription_cycle',
        subscription: 'sub_v2',
        subscription_details: { metadata },
        lines: {
          data: [
            {
              subscription_item: 'si_1',
              proration: false,
              period: { start: CICLO, end: CICLO + 30 * 86_400 },
              quantity: 1,
              amount: 58_000,
            },
          ],
          has_more: false,
        },
      },
    },
  }) as never

it('🔴 ola r13 (A, revisión r12 Important 1): la renovación v2 rechazada SIN `parent` (forma 2020-03-02) sí manda el aviso', async () => {
  mockHibrido.mockResolvedValue(false) // la compra híbrida sólo lee `parent`: en esta forma no la reconoce
  await handleStripeWebhookEvent(fallidaVieja({ kind: 'HYBRID_PURCHASE', hybridPurchaseId: 'hp_1', venueId: 'v_1', quoteHash: 'q' }))
  expect(mockAvisar).toHaveBeenCalledWith('sub_v2', expect.any(Date), new Date(CICLO * 1000))
})

it('🔴 ola r13 (A): una suscripción clásica de VenueFeature (sin `hybridPurchaseId`) no consulta lo v2, en las dos formas', async () => {
  mockHibrido.mockResolvedValue(false)
  ;(prisma.venueFeature.findFirst as jest.Mock).mockResolvedValue(null)
  await handleStripeWebhookEvent(fallidaVieja({ venueId: 'v_1', featureCode: 'CHATBOT' }))
  await handleStripeWebhookEvent(fallidaVieja(null))
  const moderna = fallida('subscription_cycle') as unknown as { data: { object: { parent: Record<string, unknown> } } }
  moderna.data.object.parent = { subscription_details: { subscription: 'sub_v2', metadata: { venueId: 'v_1' } } }
  await handleStripeWebhookEvent(moderna as never)
  expect(mockAvisar).not.toHaveBeenCalled()
})
