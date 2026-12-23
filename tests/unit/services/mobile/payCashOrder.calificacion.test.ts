/**
 * hz:e37ffebf:D4 · la calificación que el cliente dio en la caja se guarda también al cobrar en efectivo: deja el mismo efecto durable
 * `REVIEW` que el cobro con tarjeta, uno por pago y dentro de la transacción del dinero.
 *
 * Mismos dobles que `payCashOrder.redondeo.test.ts` (fake store sobre prismaMock).
 */
jest.mock('@/services/tpv/paymentEffects.service', () => ({
  ...jest.requireActual('@/services/tpv/paymentEffects.service'),
  enqueuePaymentCommissionInTx: jest.fn().mockResolvedValue(undefined),
  enqueuePaymentEffect: jest.fn().mockResolvedValue(undefined),
}))
jest.mock('@/services/venueSalesGuard', () => ({ __esModule: true, assertVenueSalesEnabled: jest.fn() }))
jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: jest.fn(() => null) } }))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({
  generateAndStoreReceipt: jest.fn().mockResolvedValue({ id: 'receipt-1' }),
}))
jest.mock('@/services/tpv/payment.tpv.service', () => ({
  mapDigitalReceiptResponse: jest.fn(() => null),
  resolveAutofacturaAvailable: jest.fn().mockResolvedValue(false),
}))
jest.mock('@/services/shared/cashDrawerPosting', () => ({
  postCashSaleToDrawer: jest.fn().mockResolvedValue('POSTED'),
  cashSaleDrawerLocalId: (paymentId: string) => `pay:${paymentId}`,
}))

import { Decimal } from '@prisma/client/runtime/library'

import { payCashOrder } from '@/services/mobile/order.mobile.service'
import { enqueuePaymentEffect } from '@/services/tpv/paymentEffects.service'
import { prismaMock } from '../../../__helpers__/setup'

function tienda(total: number) {
  const row = {
    id: 'order-1',
    orderNumber: 'ORD-1',
    venueId: 'venue-1',
    paymentStatus: 'PENDING' as string,
    status: 'CONFIRMED',
    subtotal: new Decimal(total),
    discountAmount: new Decimal(0),
    serviceChargeAmount: new Decimal(0),
    taxAmount: new Decimal(0),
    contratoDePrecio: 'IVA_INCLUIDO',
    total: new Decimal(total),
    paidAmount: new Decimal(0),
    remainingBalance: new Decimal(total),
    thirdPartyCashDue: null,
    cashTipDue: null,
    version: 1,
    areaTicketCode: null,
  }
  const creados: any[] = []
  // La transacción es OTRO objeto: escribir la reseña con el cliente de fuera se nota.
  const tx = Object.create(prismaMock)
  prismaMock.$transaction.mockImplementation(async (cb: any) => cb(tx))
  prismaMock.order.findUnique.mockImplementation(async () => ({ ...row }))
  prismaMock.order.updateMany.mockImplementation(async ({ data }: any) => {
    row.paymentStatus = data.paymentStatus ?? row.paymentStatus
    row.version += 1
    return { count: 1 }
  })
  prismaMock.payment.findMany.mockResolvedValue([])
  prismaMock.payment.create.mockImplementation(async ({ data }: any) => {
    const creado = { id: `payment-${creados.length + 1}`, ...data, receipts: [] }
    creados.push(creado)
    return creado
  })
  prismaMock.payment.findUnique.mockResolvedValue(null)
  prismaMock.venueTransaction.create.mockResolvedValue({ id: 'vtx-1' })
  prismaMock.paymentAllocation.create.mockResolvedValue({ id: 'alloc-1' })
  prismaMock.shift.findFirst.mockResolvedValue(null)
  prismaMock.staff.findUnique.mockResolvedValue({ id: 'staff-1', firstName: 'Ana', lastName: 'Cajera' })
  prismaMock.staffVenue.findFirst.mockResolvedValue({ id: 'sv-1', staffId: 'staff-1', venueId: 'venue-1', active: true })
  prismaMock.cashDrawerSession.findFirst.mockResolvedValue({ id: 'caja-abierta' })
  return { row, creados, tx }
}

const pagar = (input: Record<string, unknown>) =>
  payCashOrder('venue-1', 'order-1', { tip: 0, staffId: 'staff-1', idempotencyKey: 'llave-1', ...input } as any)

const resenas = () => (enqueuePaymentEffect as jest.Mock).mock.calls.filter(([, efecto]) => efecto.kind === 'REVIEW')

describe('payCashOrder · calificación del cliente', () => {
  beforeEach(() => jest.clearAllMocks())

  it('deja la reseña del cobro con sus estrellas y quien cobró, en la transacción del dinero', async () => {
    const { tx } = tienda(100)
    await pagar({ amount: 10000, reviewRating: 4 })
    const [[conQue, efecto]] = resenas()
    expect(conQue === tx).toBe(true)
    expect(efecto).toEqual({
      venueId: 'venue-1',
      paymentId: 'payment-1',
      orderId: 'order-1',
      kind: 'REVIEW',
      dedupeKey: 'review:payment-1:v1',
      payload: { rating: 4, servedById: 'staff-1' },
    })
  })

  it('un abono que no salda la cuenta también la guarda', async () => {
    tienda(100)
    await pagar({ amount: 4000, reviewRating: 5 })
    expect(resenas()).toHaveLength(1)
  })

  it('la misma petición repetida (respuesta perdida) devuelve el cobro sin otra reseña', async () => {
    const { creados } = tienda(100)
    await pagar({ amount: 10000, reviewRating: 4 })
    prismaMock.payment.findUnique.mockResolvedValue({ ...creados[0], orderId: 'order-1', status: 'COMPLETED' })
    await pagar({ amount: 10000, reviewRating: 4 })
    expect(creados).toHaveLength(1)
    expect(resenas()).toHaveLength(1)
  })

  it('sin calificación (app vieja o «Saltar») cobra igual y no deja reseña', async () => {
    const { creados } = tienda(100)
    await pagar({ amount: 10000 })
    expect(creados).toHaveLength(1)
    expect(resenas()).toHaveLength(0)
  })
})
