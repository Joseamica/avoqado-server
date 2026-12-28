/**
 * Varias cajas (hz:de3ca3e4:D1): en `/sync/intents` la caja del cobro se lee del payload de CADA intento, nunca del lote.
 * Dobles copiados de `sync.payCash.redondeo.test.ts`.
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

import { runWithContext, getContext } from '@/observability/executionContext'
import logger from '@/config/logger'

const BARRA = 'ckq8z1x9a0000abcd1234efgh'

describe('sync.intents.cajaPorIntento (vc-r1 #8)', () => {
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
  })

  it('un lote con dos PAY_CASH, uno «PRINCIPAL» y otro de Barra: cada cobro ve SU caja, y el tercero sin caja no hereda', async () => {
    const vistas: unknown[] = []
    ;(orderMobileService.payCashOrder as jest.Mock).mockImplementation(async () => {
      const c = getContext()
      vistas.push({ pedida: c?.cajaDelCobroPedida, deLaCola: c?.deLaCola })
      return { paymentId: `pay-${vistas.length}`, orderNumber: 'A-1', digitalReceipt: null, amount: 100, tipAmount: 0 }
    })
    const intents = [
      { id: 'i-1', seq: 1, type: 'PAY_CASH', payload: { orderId: 'order-1', amountCents: 100, cajaDelCobro: 'PRINCIPAL' } },
      { id: 'i-2', seq: 2, type: 'PAY_CASH', payload: { orderId: 'order-2', amountCents: 100, cajaDelCobro: BARRA } },
      { id: 'i-3', seq: 3, type: 'PAY_CASH', payload: { orderId: 'order-3', amountCents: 100, cajaDelCobro: 'barra 1' } },
    ]
    const acks = await runWithContext({ correlationId: 'c', source: 'http', entrypoint: 'POST /sync/intents' }, () =>
      processIntents(baseParams(intents)),
    )
    expect(acks.map(a => a.status)).toEqual(['ACKED', 'ACKED', 'ACKED'])
    expect(vistas).toEqual([
      { pedida: 'PRINCIPAL', deLaCola: true },
      { pedida: BARRA, deLaCola: true },
      // Lo que no tiene forma se ignora: el efectivo ya se cobró y va a la principal, como la cola vieja.
      { pedida: undefined, deLaCola: true },
    ])
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('cajaDelCobro mal formado'), {
      intentId: 'i-3',
      cajaDelCobro: 'barra 1',
    })
  })
})
