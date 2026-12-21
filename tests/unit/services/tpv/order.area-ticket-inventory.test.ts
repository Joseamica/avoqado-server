const deductInventoryMock = jest.fn().mockResolvedValue(undefined)
const finalizeAreaTicketPaymentMock = jest.fn()

// FT-GRAVES S-EF: payCashOrder encola la comisión del cobro en su transacción, igual que la terminal. No es objeto de esta
// suite (su prueba es tests/integration/commission/efectivoPosMovil.integration.test.ts).
jest.mock('@/services/tpv/paymentEffects.service', () => ({
  ...jest.requireActual('@/services/tpv/paymentEffects.service'),
  enqueuePaymentCommissionInTx: jest.fn().mockResolvedValue(undefined),
}))
jest.mock('@/services/venueSalesGuard', () => ({
  assertVenueSalesEnabled: jest.fn(),
}))

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null) },
}))

jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({
  generateAndStoreReceipt: jest.fn().mockResolvedValue({ id: 'receipt-1' }),
}))

jest.mock('@/services/tpv/payment.tpv.service', () => ({
  mapDigitalReceiptResponse: jest.fn(() => null),
  resolveAutofacturaAvailable: jest.fn().mockResolvedValue(false),
}))

jest.mock('@/services/mobile/areaTicketV7.mobile.service', () => ({
  // S0 (13-sep): el registrador toma la jerarquía de vales ANTES de arbitrar; aquí no hay sesión (null).
  lockAreaTicketCheckoutHierarchy: jest.fn().mockResolvedValue(null),
  lockAreaTicketCheckoutForPayment: jest.fn().mockResolvedValue({ sessionId: 'session-1', attemptId: 'attempt-1' }),
  finalizeAreaTicketPaymentInTransaction: (...args: unknown[]) => finalizeAreaTicketPaymentMock(...args),
}))

jest.mock('@/services/dashboard/autoReorder.service', () => ({
  runAutoReorderForVenue: jest.fn().mockResolvedValue({ ran: false }),
}))

jest.mock('@/services/referrals/referralQualification.service', () => ({
  onOrderPaid: jest.fn().mockResolvedValue(undefined),
}))

jest.mock('@/services/dashboard/productInventoryIntegration.service', () => ({
  deductInventoryForProduct: (...args: unknown[]) => deductInventoryMock(...args),
  getProductInventoryStatus: jest.fn(),
}))

import { getAreaTicketLineIdsCoveredByInventoryReservations } from '@/services/tpv/order.tpv.service'
import { payCashOrder } from '@/services/mobile/order.mobile.service'
import { prismaMock } from '../../../__helpers__/setup'
import { Decimal } from '@prisma/client/runtime/library'

describe('inventario de los vales por área', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('delega toda la deducción de una orden con vales a la finalización transaccional', async () => {
    const baseOrder = {
      id: 'order-area',
      orderNumber: 'AREA-1',
      paymentStatus: 'PENDING',
      status: 'PENDING',
      subtotal: new Decimal(50.5),
      discountAmount: new Decimal(0),
      serviceChargeAmount: new Decimal(0),
      tipAmount: new Decimal(0),
      total: new Decimal(50.5),
      remainingBalance: new Decimal(50.5),
      venueId: 'venue-1',
      version: 1,
      areaTicketCode: 'AREA-CODE',
      areaTicketCheckoutSession: { id: 'session-1' },
    }
    const paidOrder = {
      ...baseOrder,
      items: [
        {
          id: 'item-held',
          areaTicketLineId: 'line-held',
          productId: 'prod-held',
          productName: 'Jamón reservado',
          quantity: 1,
          weightQuantity: new Decimal(0.125),
          modifiers: [],
        },
        {
          id: 'item-normal',
          areaTicketLineId: null,
          productId: 'prod-normal',
          productName: 'Coca-Cola',
          quantity: 2,
          weightQuantity: null,
          modifiers: [],
        },
      ],
    }
    prismaMock.$transaction.mockImplementation(async (callback: any) => callback(prismaMock))
    prismaMock.staffVenue.findFirst.mockResolvedValue({ id: 'sv-1', staffId: 'staff-1', venueId: 'venue-1', active: true })
    prismaMock.payment.findUnique.mockResolvedValue(null)
    prismaMock.payment.findMany.mockResolvedValue([])
    prismaMock.shift.findFirst.mockResolvedValue(null)
    prismaMock.order.updateMany.mockResolvedValue({ count: 1 })
    prismaMock.payment.create.mockResolvedValue({ id: 'payment-1' })
    prismaMock.venueTransaction.create.mockResolvedValue({ id: 'transaction-1' })
    prismaMock.paymentAllocation.create.mockResolvedValue({ id: 'allocation-1' })
    prismaMock.order.findUnique.mockResolvedValueOnce(baseOrder).mockResolvedValueOnce(baseOrder).mockResolvedValueOnce(paidOrder)
    prismaMock.areaTicketInventoryReservation.findMany.mockResolvedValue([{ areaTicketLineId: 'line-held' }])
    finalizeAreaTicketPaymentMock.mockResolvedValue({ areaTicketOrder: true, sessionId: 'session-1' })

    await payCashOrder('venue-1', 'order-area', {
      amount: 5050,
      tip: 0,
      staffId: 'staff-1',
      idempotencyKey: 'area-payment-1',
    })
    await new Promise(resolve => setImmediate(resolve))

    expect(finalizeAreaTicketPaymentMock).toHaveBeenCalledWith(
      prismaMock,
      expect.objectContaining({
        venueId: 'venue-1',
        orderId: 'order-area',
        paymentId: 'payment-1',
        fullyPaid: true,
      }),
    )
    expect(deductInventoryMock).not.toHaveBeenCalled()
  })

  it('sólo los renglones con su reserva ACTIVE o CONSUMED quedan cubiertos; el suelto y el de vale sin reserva no', async () => {
    prismaMock.areaTicketInventoryReservation.findMany.mockResolvedValue([{ areaTicketLineId: 'line-held' }])

    const cubiertos = await getAreaTicketLineIdsCoveredByInventoryReservations('venue-1', [
      { areaTicketLineId: 'line-held' },
      { areaTicketLineId: null },
      { areaTicketLineId: 'line-sin-reserva' },
    ])

    expect([...cubiertos]).toEqual(['line-held'])
    expect(prismaMock.areaTicketInventoryReservation.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          venueId: 'venue-1',
          areaTicketLineId: { in: ['line-held', 'line-sin-reserva'] },
          status: { in: ['ACTIVE', 'CONSUMED'] },
        },
      }),
    )
  })
})

/**
 * 🔴 R12-1 (Codex recheck-16 #1): el `PAY_CASH` de la cola sin red (y la cola HTTP de Android/iOS) ya ocurrió: es dinero capturado. La
 * sesión de vales no le responde 409 por su estado (cerrada, en conciliación o cancelada); el efectivo EN VIVO sigue siendo cobro nuevo.
 */
describe('🔴 R12-1: payCashOrder le dice a la sesión de vales si el dinero ya se capturó', () => {
  const { lockAreaTicketCheckoutForPayment } = jest.requireMock('@/services/mobile/areaTicketV7.mobile.service')
  const baseOrder = {
    id: 'order-area',
    orderNumber: 'AREA-1',
    paymentStatus: 'PENDING',
    status: 'PENDING',
    subtotal: new Decimal(50.5),
    discountAmount: new Decimal(0),
    serviceChargeAmount: new Decimal(0),
    tipAmount: new Decimal(0),
    total: new Decimal(50.5),
    remainingBalance: new Decimal(50.5),
    venueId: 'venue-1',
    version: 1,
    areaTicketCode: 'AREA-CODE',
    areaTicketCheckoutSession: { id: 'session-1' },
    items: [],
  }
  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.$transaction.mockImplementation(async (callback: any) => callback(prismaMock))
    prismaMock.staffVenue.findFirst.mockResolvedValue({ id: 'sv-1', staffId: 'staff-1', venueId: 'venue-1', active: true })
    prismaMock.payment.findUnique.mockResolvedValue(null)
    prismaMock.payment.findMany.mockResolvedValue([])
    prismaMock.shift.findFirst.mockResolvedValue(null)
    prismaMock.order.updateMany.mockResolvedValue({ count: 1 })
    prismaMock.payment.create.mockResolvedValue({ id: 'payment-1' })
    prismaMock.venueTransaction.create.mockResolvedValue({ id: 'transaction-1' })
    prismaMock.paymentAllocation.create.mockResolvedValue({ id: 'allocation-1' })
    prismaMock.order.findUnique.mockResolvedValue(baseOrder)
    finalizeAreaTicketPaymentMock.mockResolvedValue({ areaTicketOrder: true, sessionId: 'session-1' })
  })

  it.each([
    ['la cola sin red (isOfflineReplay)', true, true],
    ['el efectivo en vivo', false, false],
  ])('%s ⇒ dineroCapturado: %s', async (_caso, isOfflineReplay, dineroCapturado) => {
    await payCashOrder('venue-1', 'order-area', {
      amount: 5050,
      tip: 0,
      staffId: 'staff-1',
      idempotencyKey: 'area-payment-r12',
      isOfflineReplay,
    })

    expect(lockAreaTicketCheckoutForPayment).toHaveBeenCalledWith(prismaMock, expect.objectContaining({ dineroCapturado }))
  })

  /**
   * 🔴 R13-1 (Codex r17 #1): venta de vales $100; el operador la cobra con una terminal ajena o por transferencia y lo registra EN VIVO
   * en el POS justo después de que un gerente canceló la sesión. Ese dinero ya se capturó: la sesión no le responde 409. El medio se
   * resuelve ANTES de la sesión con la clasificación que ya existe (`esCobroNuevo`), como la TPV (`cobroNuevo !== true`).
   */
  const tender = (countsAsPhysicalCash: boolean) => {
    prismaMock.venueTenderType.findFirst.mockResolvedValue({
      id: 'tender-1',
      baseMethod: countsAsPhysicalCash ? 'CASH' : 'BANK_TRANSFER',
      active: true,
      revision: 1,
      name: countsAsPhysicalCash ? 'Efectivo dólares' : 'Transferencia',
    } as any)
    prismaMock.venueTenderTypeRevision.findFirst.mockResolvedValue({
      revision: 1,
      name: countsAsPhysicalCash ? 'Efectivo dólares' : 'Transferencia',
      countsAsPhysicalCash,
      captureTip: true,
      satFormaPago: countsAsPhysicalCash ? '01' : '03',
      commissionPercent: null,
    } as any)
    return { tenderTypeId: 'tender-1', tenderRevision: 1 }
  }
  it.each([
    ['🔴 R13-1: una transferencia registrada en vivo (método fijo) ⇒ dinero capturado', () => ({ method: 'BANK_TRANSFER' as const }), true],
    ['🔴 R13-1: una terminal ajena registrada en vivo (método fijo) ⇒ dinero capturado', () => ({ method: 'CREDIT_CARD' as const }), true],
    ['🔴 R13-1: un tipo de pago del catálogo que NO entra al cajón, en vivo ⇒ dinero capturado', () => tender(false), true],
    ['regresión R13-1: un tipo de pago del catálogo que SÍ entra al cajón, en vivo ⇒ cobro nuevo', () => tender(true), false],
  ])('%s', async (_caso, medio, dineroCapturado) => {
    await payCashOrder('venue-1', 'order-area', {
      amount: 5050,
      tip: 0,
      staffId: 'staff-1',
      idempotencyKey: 'area-payment-r13',
      isOfflineReplay: false,
      ...medio(),
    })

    expect(lockAreaTicketCheckoutForPayment).toHaveBeenCalledWith(prismaMock, expect.objectContaining({ dineroCapturado }))
  })
})
