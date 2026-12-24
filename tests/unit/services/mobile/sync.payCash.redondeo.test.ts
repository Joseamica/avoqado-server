/**
 * Redondeo de efectivo (Task 3): el PAY_CASH de la cola lleva el ajuste que calculó el aparato (`cashRoundingCents`) y el modo con que
 * lo calculó (`cashRoundingMode`). El reducer valida la forma (entero |r| ≤ 49, modo conocido; otra cosa es REJECTED visible), los pasa
 * a `payCashOrder` y su acuse devuelve `cashRoundingCents`. Dobles copiados de `sync.payCash.horaDeLaVenta.test.ts`.
 */

import { processIntents } from '@/services/mobile/sync.mobile.service'
import prisma from '@/utils/prismaClient'
import * as orderMobileService from '@/services/mobile/order.mobile.service'
import * as featureAccess from '@/middlewares/checkFeatureAccess.middleware'
import * as tableOwnership from '@/middlewares/checkTableOwnership.middleware'

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    $queryRaw: jest.fn(),
    posSyncIntent: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
      delete: jest.fn(),
      deleteMany: jest.fn(),
    },
    order: { findFirst: jest.fn(), findUnique: jest.fn() },
    payment: { findUnique: jest.fn() },
    orderItem: { findMany: jest.fn() },
    kdsOrder: { findFirst: jest.fn() },
  },
}))

jest.mock('@/services/tpv/table.tpv.service', () => ({
  assignTable: jest.fn(),
  moveOrderToTable: jest.fn(),
  assignOrderWaiter: jest.fn(),
  clearTable: jest.fn(),
}))
jest.mock('@/services/tpv/order.tpv.service', () => ({ addItemsToOrder: jest.fn() }))
jest.mock('@/services/mobile/order.mobile.service', () => ({
  payCashOrder: jest.fn(),
  applyOrderDiscount: jest.fn(),
  updateOrderDetails: jest.fn(),
  cancelOrder: jest.fn(),
  splitOrderItems: jest.fn(),
  splitOrderBySeat: jest.fn(),
  mergeOrders: jest.fn(),
}))
jest.mock('@/services/mobile/comp-item.mobile.service', () => ({ compWholeOrder: jest.fn() }))
jest.mock('@/services/mobile/service-charge.mobile.service', () => ({ applyServiceCharge: jest.fn() }))
jest.mock('@/services/promotions/promotion.service', () => ({ applyPromotionToOrder: jest.fn(), removeIntentPromotions: jest.fn() }))
jest.mock('@/middlewares/checkFeatureAccess.middleware', () => ({ hasFeatureAccess: jest.fn() }))
jest.mock('@/middlewares/checkTableOwnership.middleware', () => ({
  isTableOwnershipEnforced: jest.fn(),
  staffCanManageAllTables: jest.fn(),
  // Las dos listas de override son datos, no comportamiento: se exponen tal cual para
  // poder afirmar CUÁL monta cada intent (el cobro usa la acotada).
  DEFAULT_OWNERSHIP_OVERRIDES: ['tables:manage-all'],
  PAYMENT_OWNERSHIP_OVERRIDES: ['tables:manage-all', 'tables:pay-any'],
}))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
jest.mock('@/services/kds/kitchenTicketAuthoring.service', () => ({ markKitchenTicket: jest.fn() }))
jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}))

// Cierres y borrados de la reserva van condicionados a su turno (plan 2026-10-13-sync-retoma-por-llave): por defecto
// el turno sigue siendo de este request.
beforeEach(() => {
  ;(prisma.posSyncIntent.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
  ;(prisma.posSyncIntent.deleteMany as jest.Mock).mockResolvedValue({ count: 1 })
})

const VENUE = 'venue-1'
const STAFF = 'staff-juan'

const baseParams = (intents: any[]) => ({
  venueId: VENUE,
  staffId: STAFF,
  deviceId: 'device-a',
  intents,
  authorizeIntent: jest.fn((_intent: any, _permission: string) => true),
})

describe('PAY_CASH · redondeo de efectivo', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    ;(prisma.posSyncIntent.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    ;(prisma.posSyncIntent.deleteMany as jest.Mock).mockResolvedValue({ count: 1 })
    ;(prisma.posSyncIntent.findUnique as jest.Mock).mockResolvedValue(null)
    ;(prisma.posSyncIntent.findFirst as jest.Mock).mockResolvedValue(null)
    ;(prisma.posSyncIntent.create as jest.Mock).mockResolvedValue({})
    ;(prisma.posSyncIntent.update as jest.Mock).mockResolvedValue({})
    ;(featureAccess.hasFeatureAccess as jest.Mock).mockResolvedValue({ hasAccess: true })
    ;(tableOwnership.isTableOwnershipEnforced as jest.Mock).mockResolvedValue(false)
    ;(prisma.payment.findUnique as jest.Mock).mockResolvedValue(null)
    ;(orderMobileService.payCashOrder as jest.Mock).mockResolvedValue({
      paymentId: 'pay-1',
      orderNumber: 'A-1',
      digitalReceipt: null,
      amount: 3992,
      tipAmount: 0,
      cashRetainedCents: 4000,
      cashRoundingCents: 8,
    })
  })

  it('pasa r y el modo del aparato a payCashOrder, y el acuse devuelve cashRoundingCents', async () => {
    const acks = await processIntents(
      baseParams([
        {
          id: 'i-r',
          type: 'PAY_CASH',
          payload: { orderId: 'order-1', amountCents: 3992, cashRoundingCents: 8, cashRoundingMode: 'UP' },
        },
      ]),
    )
    expect(acks[0]).toMatchObject({ status: 'ACKED', result: { cashRoundingCents: 8, cashRetainedCents: 4000 } })
    expect(orderMobileService.payCashOrder).toHaveBeenCalledWith(
      VENUE,
      'order-1',
      expect.objectContaining({ amount: 3992, cashRoundingCents: 8, cashRoundingMode: 'UP' }),
    )
  })

  it('sin los campos (app vieja) no los inventa', async () => {
    await processIntents(baseParams([{ id: 'i-viejo', type: 'PAY_CASH', payload: { orderId: 'order-1', amountCents: 3992 } }]))
    const input = (orderMobileService.payCashOrder as jest.Mock).mock.calls[0][2]
    expect(input.cashRoundingCents).toBeUndefined()
    expect(input.cashRoundingMode).toBeUndefined()
  })

  it.each([
    ['r con decimales', { cashRoundingCents: 8.5, cashRoundingMode: 'UP' }],
    ['r fuera de rango', { cashRoundingCents: 50, cashRoundingMode: 'UP' }],
    ['r que no es número', { cashRoundingCents: '8', cashRoundingMode: 'UP' }],
    ['modo desconocido', { cashRoundingCents: 8, cashRoundingMode: 'HALF' }],
  ])('%s ⇒ REJECTED visible, sin cobrar', async (_c, extra) => {
    const acks = await processIntents(
      baseParams([{ id: 'i-mal', type: 'PAY_CASH', payload: { orderId: 'order-1', amountCents: 3992, ...extra } }]),
    )
    expect(acks[0]).toMatchObject({ status: 'REJECTED', errorCode: 'INVALID_PAYLOAD' })
    expect(orderMobileService.payCashOrder).not.toHaveBeenCalled()
  })

  // Codex código r1 #5: con ajuste, 3991.5¢ + 0.5¢ dejaba el asiento en $40.00 y la respuesta en $40.01.
  it.each([
    ['venta con fracción de centavo', { amountCents: 3991.5, tipCents: 0.5 }],
    ['propina con fracción de centavo', { amountCents: 3992, tipCents: 0.5 }],
  ])('🔴 con ajuste ≠ 0, %s ⇒ REJECTED INVALID_PAYLOAD en español, sin cobrar', async (_c, importes) => {
    const acks = await processIntents(
      baseParams([
        { id: 'i-fraccion', type: 'PAY_CASH', payload: { orderId: 'order-1', ...importes, cashRoundingCents: 8, cashRoundingMode: 'UP' } },
      ]),
    )
    expect(acks[0]).toMatchObject({ status: 'REJECTED', errorCode: 'INVALID_PAYLOAD' })
    expect(acks[0].message).toMatch(/centavos enteros/)
    expect(orderMobileService.payCashOrder).not.toHaveBeenCalled()
  })

  it('sin ajuste, la fracción sigue como hoy (apps viejas): llega a payCashOrder', async () => {
    await processIntents(
      baseParams([{ id: 'i-vieja', type: 'PAY_CASH', payload: { orderId: 'order-1', amountCents: 3991.5, tipCents: 0.5 } }]),
    )
    expect(orderMobileService.payCashOrder).toHaveBeenCalled()
  })
})
