/**
 * 🔴 Founder 1-dic «Sí, como Toast» (hz:52819893:D10). MESAS → PAGAR, dos cajas sobre la misma cuenta.
 *
 * CAJERA B liquida la mesa; el efectivo EN VIVO de CAJERA A recibe 400 «Order is already paid» (o el 409 ORDER_BALANCE_CHANGED) y no
 * se escribe nada. Si después esa MISMA llave llega como dinero ya capturado (`isOfflineReplay`: la cola tras una respuesta perdida,
 * el barrido, «Sí, se cobró»), el servidor la REGISTRA por S1/S2 con su aviso de sobrepago, como siempre: no recuerda el rechazo.
 *
 * El 30-nov (hz:52819893:D6, nunca publicado) el servidor guardaba ese rechazo por llave y se lo repetía a la cola. Con la respuesta
 * perdida la cajera ya tenía el efectivo: quedaba en el cajón fuera de Avoqado y la mesa trabada en esa caja. Ni Toast ni Square
 * rechazan dinero que un aparato ya cobró. Integración contra Postgres: `tests/integration/mobile/reenvioSeRegistra.integration.test.ts`.
 */
jest.mock('@/services/tpv/paymentEffects.service', () => ({
  ...jest.requireActual('@/services/tpv/paymentEffects.service'),
  enqueuePaymentCommissionInTx: jest.fn().mockResolvedValue(undefined),
}))
jest.mock('@/services/venueSalesGuard', () => ({ __esModule: true, assertVenueSalesEnabled: jest.fn() }))
jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: jest.fn(() => null) } }))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn().mockResolvedValue({ id: 'r-1' }) }))
jest.mock('@/services/tpv/payment.tpv.service', () => ({
  mapDigitalReceiptResponse: jest.fn(() => null),
  resolveAutofacturaAvailable: jest.fn().mockResolvedValue(false),
}))
jest.mock('@/services/inventory/inventoryPosting.service', () => ({
  createSalePostingInTx: jest.fn().mockResolvedValue(null),
  applySalePosting: jest.fn().mockResolvedValue(null),
}))
jest.mock('@/services/dashboard/autoReorder.service', () => ({ runAutoReorderForVenue: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@/services/referrals/referralQualification.service', () => ({ onOrderPaid: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@/services/shared/loyaltyOnPaidOrder', () => ({ awardLoyaltyForPaidOrder: jest.fn().mockResolvedValue(undefined) }))

import { Decimal } from '@prisma/client/runtime/library'

import logger from '@/config/logger'
import { payCashOrder } from '@/services/mobile/order.mobile.service'
import { prismaMock } from '../../../__helpers__/setup'

function seedOrder(overrides: Record<string, unknown> = {}) {
  prismaMock.$transaction.mockImplementation(async (cb: any) => cb(prismaMock))
  prismaMock.order.findUnique.mockResolvedValue({
    id: 'order-1',
    orderNumber: 'ORD-1',
    paymentStatus: 'PENDING',
    status: 'PENDING',
    subtotal: new Decimal(90),
    discountAmount: new Decimal(0),
    serviceChargeAmount: new Decimal(0),
    total: new Decimal(90),
    remainingBalance: new Decimal(90),
    version: 1,
    venueId: 'venue-1',
    areaTicketCheckoutSession: null,
    customerId: null,
    customer: null,
    originSystem: 'AVOQADO',
    ...overrides,
  })
  prismaMock.payment.findUnique.mockReset()
  prismaMock.payment.findUnique.mockResolvedValue(null)
  prismaMock.cobroRechazado.findUnique.mockReset()
  prismaMock.cobroRechazado.findUnique.mockResolvedValue(null)
  prismaMock.cobroRechazado.createMany.mockReset()
  prismaMock.cobroRechazado.createMany.mockResolvedValue({ count: 1 })
  prismaMock.payment.findMany.mockResolvedValue([])
  prismaMock.orderItem.findMany.mockResolvedValue([])
  prismaMock.staff.findUnique.mockResolvedValue({ id: 'staff-1' })
  prismaMock.staffVenue.findFirst.mockResolvedValue({ id: 'sv-1', staffId: 'staff-1', venueId: 'venue-1', active: true })
  prismaMock.shift.findFirst.mockResolvedValue(null)
  prismaMock.payment.create.mockResolvedValue({ id: 'payment-1', receipts: [] })
  prismaMock.venueTransaction.create.mockResolvedValue({ id: 'vtx-1' })
  prismaMock.paymentAllocation.create.mockResolvedValue({ id: 'alloc-1' })
  prismaMock.order.updateMany.mockResolvedValue({ count: 1 })
  prismaMock.activityLog.create.mockResolvedValue({})
}

const pagada = { status: 'COMPLETED', paymentStatus: 'PAID', remainingBalance: new Decimal(0) }
const otraCajaAbono50 = () =>
  prismaMock.payment.findMany.mockResolvedValue([{ amount: new Decimal(50), tipAmount: new Decimal(0), type: 'REGULAR' }])
/** Una fila que alguna base de pruebas pudo conservar de cuando el servidor recordaba: no debe cambiar nada. */
const filaVieja = (extra: Record<string, unknown> = {}) => ({
  orderId: 'order-1',
  statusCode: 400,
  message: 'Order is already paid',
  code: null,
  details: null,
  createdAt: new Date('2026-11-30T18:00:00Z'),
  ...extra,
})
const sinMemoria = () => {
  expect(prismaMock.cobroRechazado.createMany).not.toHaveBeenCalled()
  expect(prismaMock.cobroRechazado.findUnique).not.toHaveBeenCalled()
}

describe('como Toast · el servidor NO recuerda un rechazo en vivo y lo que la cola reenvía se registra (S1/S2)', () => {
  beforeEach(() => jest.clearAllMocks())

  it('T1 en vivo sobre una cuenta PAGADA: 400 «Order is already paid», nada de dinero y NADA guardado por llave', async () => {
    seedOrder(pagada)

    const error = await payCashOrder('venue-1', 'order-1', { amount: 9000, tip: 0, staffId: 'staff-1', idempotencyKey: 'k-a' }).catch(
      e => e,
    )

    expect(error).toMatchObject({ statusCode: 400, message: 'Order is already paid' })
    expect(prismaMock.payment.create).not.toHaveBeenCalled()
    sinMemoria()
  })

  it('T2 en vivo con el saldo cambiado: 409 ORDER_BALANCE_CHANGED con sus details, nada de dinero y NADA guardado', async () => {
    seedOrder()
    otraCajaAbono50()

    const error = await payCashOrder('venue-1', 'order-1', {
      amount: 9000,
      tip: 0,
      staffId: 'staff-1',
      idempotencyKey: 'k-409',
      expectedRemainingCents: 9000,
    }).catch(e => e)

    expect(error).toMatchObject({
      statusCode: 409,
      code: 'ORDER_BALANCE_CHANGED',
      details: { remainingCents: 4000, expectedRemainingCents: 9000 },
    })
    expect(prismaMock.payment.create).not.toHaveBeenCalled()
    sinMemoria()
  })

  it('T3 una transferencia registrada EN VIVO sobre la cuenta pagada (hz:3642d917:D6): el mismo 400 y NADA guardado', async () => {
    seedOrder(pagada)

    const error = await payCashOrder('venue-1', 'order-1', {
      amount: 9000,
      tip: 0,
      method: 'BANK_TRANSFER',
      externalSource: 'Transferencia',
      staffId: 'staff-1',
      idempotencyKey: 'k-t',
    }).catch(e => e)

    expect(error).toMatchObject({ statusCode: 400, message: 'Order is already paid' })
    expect(prismaMock.payment.create).not.toHaveBeenCalled()
    sinMemoria()
  })

  it('T4 🔴 la COLA reenvía la llave del efectivo que se rechazó en vivo sobre la cuenta pagada: se REGISTRA (S1), aunque quede una fila vieja', async () => {
    seedOrder(pagada)
    prismaMock.payment.findMany.mockResolvedValue([{ amount: new Decimal(90), tipAmount: new Decimal(0), type: 'REGULAR' }])
    prismaMock.cobroRechazado.findUnique.mockResolvedValue(filaVieja())
    jest.spyOn(logger, 'error').mockImplementation(() => logger)

    await payCashOrder('venue-1', 'order-1', { amount: 9000, tip: 0, staffId: 'staff-1', idempotencyKey: 'k-a', isOfflineReplay: true })

    expect(prismaMock.payment.create).toHaveBeenCalledTimes(1)
    sinMemoria()
  })

  it('T5 🔴 la COLA reenvía la llave del 409: el efectivo que la cajera ya recibió se registra COMPLETO (S2, sin recorte)', async () => {
    seedOrder()
    otraCajaAbono50()
    prismaMock.cobroRechazado.findUnique.mockResolvedValue(
      filaVieja({ statusCode: 409, code: 'ORDER_BALANCE_CHANGED', details: { remainingCents: 4000, expectedRemainingCents: 9000 } }),
    )
    jest.spyOn(logger, 'error').mockImplementation(() => logger)

    const r = await payCashOrder('venue-1', 'order-1', {
      amount: 9000,
      tip: 0,
      staffId: 'staff-1',
      idempotencyKey: 'k-409',
      isOfflineReplay: true,
      expectedRemainingCents: 9000,
    })

    expect(r.amount).toBe(9000)
    expect(prismaMock.payment.create).toHaveBeenCalledTimes(1)
    sinMemoria()
  })

  it('T6 si la llave ya tiene un COBRO, el reenvío devuelve ese cobro (idempotente) y no crea otro', async () => {
    seedOrder(pagada)
    prismaMock.payment.findUnique.mockResolvedValue({
      id: 'payment-previo',
      orderId: 'order-1',
      amount: new Decimal(90),
      tipAmount: new Decimal(0),
      method: 'CASH',
      status: 'COMPLETED',
      type: 'REGULAR',
      receipts: [],
    })

    const r = await payCashOrder('venue-1', 'order-1', {
      amount: 9000,
      tip: 0,
      staffId: 'staff-1',
      idempotencyKey: 'k-a',
      isOfflineReplay: true,
    })

    expect(r.paymentId).toBe('payment-previo')
    expect(prismaMock.payment.create).not.toHaveBeenCalled()
    sinMemoria()
  })

  it('T7 un reintento EN VIVO con una llave que antes se rechazó se juzga con la cuenta de hoy: si ya cabe, se cobra', async () => {
    seedOrder() // la cuenta está abierta y debe $90

    const r = await payCashOrder('venue-1', 'order-1', { amount: 9000, tip: 0, staffId: 'staff-1', idempotencyKey: 'k-a' })

    expect(r.amount).toBe(9000)
    expect(prismaMock.payment.create).toHaveBeenCalledTimes(1)
    sinMemoria()
  })
})
